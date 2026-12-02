/*
 * Loon cron 脚本：把「AI 优选节点」策略组切换到真正落地美国的节点
 *
 * 实现方式（对应 Loon Manual · Script API）：
 *   $httpClient.get({ url, timeout, node }) 的 node 参数可以指定本次请求走的节点，
 *   所以不需要切换策略组就能逐节点测出口；全部测完再 setSelectPolicy 选最优。
 *   注意：Loon 的 $httpClient timeout 单位是毫秒（默认 5000ms）。
 *
 * 依赖：
 *   1. 策略组：AI 优选节点 = select,美国节点（兼容旧名「AI 出口」）
 *   2. 插件里挂 cron 触发（默认每 2 小时）
 *
 * 双判据（strict_google，默认开启）：出口 IP 归属为 US 后，再请求 google.com 确认
 *   没有被 302 到 google.com.hk（pref=hkredirect）；只有两项都通过才会被选中。
 *
 * 组名做了空白/全角空格归一化匹配；如果策略组引用的是子策略组，会自动展开一层。
 * 作者：chale
 */
(function () {
  var GROUP = "AI 优选节点";
  var GROUP_ALIASES = ["AI 优选节点", "AI 出口"];
  var STORE = "node_landing";
  var OPT = (typeof $argument === "object" && $argument !== null) ? $argument : {};
  var SKIP_BAD = OPT.skip_bad === true || String(OPT.skip_bad) === "true";
  var STRICT = OPT.strict_google === true || String(OPT.strict_google) === "true";
  var SKIP_HOURS = Number(OPT.skip_hours);
  if (!isFinite(SKIP_HOURS) || SKIP_HOURS <= 0) SKIP_HOURS = 48;
  var MAX_MS = 240 * 1000;      // 整轮时间预算
  var HTTP_TIMEOUT = 6000;      // 毫秒
  var ENDPOINTS = [
    "https://ipinfo.io/json?t=",
    "https://ipapi.co/json/?t="
  ];

  function norm(s) {
    return String(s === undefined || s === null ? "" : s).replace(/[\s\u3000]+/g, "").toLowerCase();
  }

  function parse(text) {
    try { return JSON.parse(text || "null"); } catch (e) { return null; }
  }

  function log(msg) {
    try {
      console.log("[AI出口] " + (typeof msg === "string" ? msg : JSON.stringify(msg)));
    } catch (e) {}
  }

  function groupNames() {
    var names = [];
    try {
      var cfg = parse($config.getConfig() || "{}") || {};
      names = (cfg.all_policy_groups || []).map(function (g) {
        if (typeof g === "string") return g;
        return g && (g.name || g.policyName || g.title || g.groupName);
      }).filter(function (v) { return v; });
    } catch (e) { names = []; }
    return names;
  }

  function resolveName(target, names) {
    if (names.indexOf(target) >= 0) return target;
    var t = norm(target);
    for (var i = 0; i < names.length; i++) {
      if (norm(names[i]) === t) return names[i];
    }
    return null;
  }

  function countryOf(text) {
    var d = parse(text);
    if (!d || typeof d !== "object") return null;
    return d.country || d.country_code || null;
  }

  function ipOf(text) {
    var d = parse(text);
    return (d && (d.ip || d.query)) || null;
  }

  function cityOf(text) {
    var d = parse(text);
    return (d && (d.city || d.region)) || "";
  }

  function orgOf(text) {
    var d = parse(text);
    if (!d) return "";
    var asn = d.asn ? (/^AS/i.test(String(d.asn)) ? String(d.asn) : "AS" + d.asn) : "";
    var org = d.org || d.organization || d.isp || d.asn_organization || "";
    if (asn && org && String(org).indexOf(asn) === 0) org = String(org).slice(asn.length).trim();
    return [asn, org].filter(function (v) { return v; }).join(" ");
  }

  function storeMerge(name, patch) {
    if (typeof $persistentStore === "undefined") return;
    var all = {};
    try { all = parse($persistentStore.read(STORE) || "{}") || {}; } catch (e) { all = {}; }
    var old = all[name] || {};
    for (var k in patch) { if (Object.prototype.hasOwnProperty.call(patch, k)) old[k] = patch[k]; }
    all[name] = old;
    var keys = Object.keys(all);
    if (keys.length > 200) {
      keys.sort(function (a, b) { return (all[a].ts || 0) - (all[b].ts || 0); })
        .slice(0, keys.length - 200)
        .forEach(function (k) { delete all[k]; });
    }
    try { $persistentStore.write(JSON.stringify(all), STORE); } catch (e) {}
  }

  function readStore() {
    var all = {};
    try { all = parse($persistentStore.read(STORE) || "{}") || {}; } catch (e) { all = {}; }
    return all;
  }

  if (typeof $config === "undefined" || typeof $config.getSubPolicies !== "function") {
    if (typeof $notification !== "undefined") {
      $notification.post("AI 落地自动切换", "脚本 API 不可用", "当前 Loon 版本不支持 $config，请升级");
    }
    return $done();
  }

  var names = groupNames();
  log("启动 · 策略组总数=" + names.length + " · 列表=" + names.join(" | "));
  var groupName = null;
  for (var ai = 0; ai < GROUP_ALIASES.length && !groupName; ai++) {
    groupName = resolveName(GROUP_ALIASES[ai], names);
  }
  log("目标组=" + GROUP_ALIASES.join(" / ") + " · 匹配到=" + (groupName || "无"));

  if (!groupName) {
    log("未找到目标策略组，退出");
    $notification.post(
      "AI 落地自动切换",
      "策略组「" + GROUP + "」不存在",
      names.length
        ? "现有策略组：" + names.slice(0, 8).join(" / ") + (names.length > 8 ? " …" : "")
        : "请先在配置 [Proxy Group] 添加：AI 优选节点 = select,美国节点"
    );
    return $done();
  }

  var original = null;
  try { original = $config.getSelectedPolicy(groupName); } catch (e) { original = null; }

  function isGroupItem(it) {
    return it.type === "policy" || it.type === "group" || names.indexOf(it.name) >= 0;
  }

  function policyItems(text) {
    var arr = parse(text || "[]");
    if (!arr || !Array.isArray(arr)) return [];
    return arr.map(function (it) {
      if (typeof it === "string") return { name: it, type: "" };
      if (it && typeof it === "object") {
        return { name: it.name || it.policyName || "", type: String(it.type || "").toLowerCase() };
      }
      return null;
    }).filter(function (it) { return it && it.name; });
  }

  function collectNodes(items, callback) {
    var out = [];
    var groups = [];
    items.forEach(function (it) {
      if (isGroupItem(it)) {
        if (groups.indexOf(it.name) < 0) groups.push(it.name);
      } else if (out.indexOf(it.name) < 0) {
        out.push(it.name);
      }
    });
    if (!groups.length) return callback(out);
    log("展开子策略组：" + groups.join(" | "));
    var left = groups.length;
    groups.forEach(function (g) {
      $config.getSubPolicies(g, function (t2) {
        policyItems(t2).forEach(function (it) {
          if (out.indexOf(it.name) < 0) out.push(it.name);
        });
        left -= 1;
        if (left === 0) callback(out);
      });
    });
  }

  function start(allNodes) {
    var nodes = allNodes;
    var skipped = 0;
    if (SKIP_BAD) {
      var history = readStore();
      nodes = nodes.filter(function (n) {
        var e = history[n];
        if (e && Number(e.skipUntil || 0) > Date.now()) { skipped += 1; return false; }
        return true;
      });
      log("跳过开关=开 · 跳过 " + skipped + " 个（" + SKIP_HOURS + "h 内连续失败/非美国）");
    } else {
      log("跳过开关=关 · 全量测试");
    }
    if (!nodes.length) {
      log("没有可用节点，退出");
      $notification.post(
        "AI 落地自动切换",
        "策略组「" + groupName + "」没有可用节点",
        "现有策略组：" + names.slice(0, 6).join(" / ")
      );
      return $done();
    }

    var startTime = Date.now();
    var index = 0;
    var tested = 0;
    var failed = 0;
    var us = [];
    var other = [];
    var ips = {};

    function probe(endpointIndex, name, callback) {
      var started = Date.now();
      $httpClient.get({
        url: ENDPOINTS[endpointIndex] + Date.now(),
        timeout: HTTP_TIMEOUT,
        node: name,
        headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" }
      }, function (err, resp, data) {
        var country = err ? null : countryOf(data);
        if (!country && !err && endpointIndex + 1 < ENDPOINTS.length) {
          return probe(endpointIndex + 1, name, callback);
        }
        callback(country, Date.now() - started, data, err);
      });
    }

    function finish() {
      var sameIp = tested > 2 && Object.keys(ips).length === 1;
      var warn = sameIp ? " · ⚠️ 出口 IP 相同，检查节点是否真的可用" : "";
      us.sort(function (a, b) { return a.ms - b.ms; });
      log("结束：检测=" + tested + "/" + nodes.length + " · 美国=" + us.length +
        " · 其他=" + other.join(",") + " · 失败=" + failed + " · 同IP=" + sameIp);

      if (us.length) {
        var best = us[0];
        $config.setSelectPolicy(groupName, best.name);
        $notification.post(
          "AI 落地自动切换",
          "已选中 " + best.name,
          "US " + best.city + " · " + best.ms + "ms · 检测 " + tested + "/" + nodes.length +
          (other.length ? " · 非美 " + other.length : "") + (skipped ? " · 跳过 " + skipped : "") + warn
        );
      } else {
        $notification.post(
          "AI 落地自动切换",
          "本轮没测到美国节点",
          "保留当前「" + (original || "原选择") + "」· 检测 " + tested + "/" + nodes.length +
          " · 失败 " + failed + (skipped ? " · 跳过 " + skipped : "") +
          (other.length ? " · 其他地区 " + other.slice(0, 5).join(",") : "")
        );
      }
      $done();
    }

    // 第二判据：从 Google 的视角确认地区（香港会 302 到 google.com.hk / pref=hkredirect）
    function googleCheck(name, callback) {
      var started = Date.now();
      $httpClient.get({
        url: "https://www.google.com/?t=" + Date.now(),
        timeout: HTTP_TIMEOUT,
        node: name,
        "auto-redirect": false,
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
          "Accept": "text/html"
        }
      }, function (err, resp, data) {
        if (err) return callback("ERR", Date.now() - started);
        var loc = "";
        try {
          var h = (resp && resp.headers) || {};
          loc = h.location || h.Location || "";
        } catch (e) {}
        if (loc) return callback(/hkredirect|google\.com\.hk/i.test(loc) ? "HK" : "OK", Date.now() - started);
        var st = resp && (resp.status || resp.statusCode);
        callback(st ? "OK" : "ERR", Date.now() - started);
      });
    }

    function record(name, country, ms, data, err, google) {
      tested++;
      var ip = ipOf(data);
      if (ip) ips[ip] = (ips[ip] || 0) + 1;
      if (!country) failed++;

      var ok = country === "US" && (!STRICT || google === "OK");
      log("结果 " + name + " => " + (country || "FAIL") + " " + ms + "ms " + (ip || "") +
        (google ? " · Google=" + google : "") + (err ? " · " + String(err).slice(0, 60) : ""));

      var prev = readStore()[name] || {};
      var failStreak = country ? 0 : (Number(prev.failStreak || 0) + 1);
      var nonUsStreak = country ? (ok ? 0 : Number(prev.nonUsStreak || 0) + 1) : 0;
      var skipUntil = (failStreak >= 2 || nonUsStreak >= 2) ? Date.now() + SKIP_HOURS * 3600 * 1000 : 0;

      storeMerge(name, {
        ip: ip || "",
        country: country || "",
        city: cityOf(data),
        org: orgOf(data),
        google: google || "",
        ms: ms,
        failStreak: failStreak,
        nonUsStreak: nonUsStreak,
        skipUntil: skipUntil,
        ts: Date.now()
      });

      if (ok) {
        us.push({ name: name, ms: ms, city: cityOf(data) });
      } else if (country === "US" && google === "HK") {
        other.push("US→HK");
      } else if (country) {
        other.push(country);
      }
      next();
    }

    function next() {
      if (index >= nodes.length || Date.now() - startTime > MAX_MS) return finish();

      var name = nodes[index++];
      probe(0, name, function (country, ms, data, err) {
        if (country === "US" && STRICT) {
          return googleCheck(name, function (g) {
            record(name, country, ms, data, err, g);
          });
        }
        record(name, country, ms, data, err, "");
      });
    }

    next();
  }

  $config.getSubPolicies(groupName, function (text) {
    log("getSubPolicies 原始返回=" + String(text || "(空)").slice(0, 400));
    var items = policyItems(text);
    if (!items.length) {
      log("节点为空，退出");
      $notification.post(
        "AI 落地自动切换",
        "策略组「" + groupName + "」没有可用节点",
        "getSubPolicies 返回：" + String(text || "空").slice(0, 60)
      );
      return $done();
    }
    log("解析到 " + items.length + " 项 · 类型=" + items.map(function (it) { return it.type || "?"; }).join(","));
    collectNodes(items, function (nodes) {
      log("节点数=" + nodes.length + " · 前 10 个=" + nodes.slice(0, 10).join(" | "));
      start(nodes);
    });
  });
})();
