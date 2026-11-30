/*
 * Loon cron 脚本：把「AI 出口」策略组切换到真正落地美国的节点
 *
 * 依赖（见 Loon_Auto_Select_Config.lcf）：
 *   1. 策略组：AI 出口 = select,美国节点
 *   2. 规则：DOMAIN,ipinfo.io,AI 出口  /  DOMAIN,ipapi.co,AI 出口
 *      测试请求只有命中这两条规则，走的才是「AI 出口」当前选中的节点
 *   3. 插件里挂 cron 触发（默认每 6 小时）
 *
 * 逻辑：枚举策略组里的节点 -> 逐个切换 -> 请求出口信息 -> 记录 country=US ->
 *       最后切到延迟最低的美国节点；一个都没测到则恢复原选择并通知。
 * 组名做了空白/全角空格归一化匹配，兼容「AI 出口」「AI出口」「AI　出口」等写法；
 * 如果策略组引用的是子策略组，会自动展开一层。
 * 作者：chale
 */
(function () {
  var GROUP = "AI 出口";
  var STORE = "node_landing";
  var MAX_MS = 240 * 1000;      // 整轮时间预算
  var SWITCH_DELAY = 700;       // 切换节点后等待生效
  var HTTP_TIMEOUT = 6;         // 秒
  var ENDPOINTS = [
    "https://ipinfo.io/json?t=",
    "https://ipapi.co/json/?t="
  ];

  function norm(s) {
    return String(s === undefined || s === null ? "" : s).replace(/[\s\u3000]+/g, "").toLowerCase();
  }

  function log(msg) {
    try {
      console.log("[AI落地] " + (typeof msg === "string" ? msg : JSON.stringify(msg)));
    } catch (e) {}
  }

  function parse(text) {
    try { return JSON.parse(text || "null"); } catch (e) { return null; }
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

  if (typeof $config === "undefined" || typeof $config.getSubPolicies !== "function") {
    if (typeof $notification !== "undefined") {
      $notification.post("AI 落地自动切换", "脚本 API 不可用", "当前 Loon 版本不支持 $config，请升级");
    }
    return $done();
  }

  var names = groupNames();
  log("启动 · 策略组总数=" + names.length + " · 列表=" + names.join(" | "));
  var groupName = resolveName(GROUP, names);
  log("目标组=" + GROUP + " · 匹配到=" + (groupName || "无"));
  if (!groupName) {
    log("未找到目标策略组，退出");
    $notification.post(
      "AI 落地自动切换",
      "策略组「" + GROUP + "」不存在",
      names.length
        ? "现有策略组：" + names.slice(0, 8).join(" / ") + (names.length > 8 ? " …" : "")
        : "请先在配置 [Proxy Group] 添加：AI 出口 = select,美国节点"
    );
    return $done();
  }

  var original = null;
  try { original = $config.getSelectedPolicy(groupName); } catch (e) { original = null; }

  function start(nodes) {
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
    var switchFail = 0;
    var us = [];
    var other = [];
    var ips = {};

    function probe(endpointIndex, callback) {
      var started = Date.now();
      $httpClient.get({ url: ENDPOINTS[endpointIndex] + Date.now(), timeout: HTTP_TIMEOUT }, function (err, resp, data) {
        var country = err ? null : countryOf(data);
        if (!country && endpointIndex + 1 < ENDPOINTS.length) {
          return probe(endpointIndex + 1, callback);
        }
        callback(country, Date.now() - started, data);
      });
    }

    function finish() {
      var sameIp = tested > 2 && Object.keys(ips).length === 1;
      var warn = sameIp ? " · ⚠️ 出口 IP 相同，检查 ipinfo.io 规则是否生效" : "";
      var groupHint = groupName === GROUP ? "" : " · 组名 " + groupName;
      us.sort(function (a, b) { return a.ms - b.ms; });
      log("结束：检测=" + tested + "/" + nodes.length + " · 美国=" + us.length + " · 其他=" + other.join(",") + " · 切换失败=" + switchFail + " · 同IP=" + sameIp);

      if (us.length) {
        var best = us[0];
        $config.setSelectPolicy(groupName, best.name);
        $notification.post(
          "AI 落地自动切换",
          "已选中 " + best.name,
          "US " + best.city + " · " + best.ms + "ms · 检测 " + tested + "/" + nodes.length +
          (other.length ? " · 非美 " + other.length : "") + warn + groupHint
        );
      } else if (!tested && switchFail) {
        $notification.post(
          "AI 落地自动切换",
          "无法切换节点",
          "策略组「" + groupName + "」的选项可能不是节点（而是子策略组），请把它改成 select,美国节点"
        );
      } else {
        if (original) $config.setSelectPolicy(groupName, original);
        $notification.post(
          "AI 落地自动切换",
          "本轮没测到美国节点",
          "已恢复「" + (original || "原选择") + "」· 检测 " + tested + "/" + nodes.length +
          (other.length ? " · 其他地区 " + other.slice(0, 5).join(",") : "") + warn
        );
      }
      $done();
    }

    function next() {
      if (index >= nodes.length || Date.now() - startTime > MAX_MS) return finish();

      var name = nodes[index++];
      var changed = false;
      try { changed = $config.setSelectPolicy(groupName, name); } catch (e) { changed = false; }
      log("切换 " + name + " => " + changed);
      if (!changed) { switchFail++; return next(); }

      setTimeout(function () {
        probe(0, function (country, ms, data) {
          tested++;
          var ip = ipOf(data);
          log("结果 " + name + " => " + (country || "FAIL") + " " + (ms || 0) + "ms " + (ip || ""));
          if (ip) ips[ip] = (ips[ip] || 0) + 1;
          storeMerge(name, {
            ip: ip || "",
            country: country || "",
            city: cityOf(data),
            org: orgOf(data),
            ms: ms,
            ts: Date.now()
          });
          if (country === "US") {
            us.push({ name: name, ms: ms, city: cityOf(data) });
          } else if (country) {
            other.push(country);
          }
          next();
        });
      }, SWITCH_DELAY);
    }

    next();
  }

  // getSubPolicies 返回的是对象数组：[{"type":"node","name":"..."}]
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

  function collectNodeNames(items, callback) {
    var out = [];
    var groups = [];
    items.forEach(function (it) {
      var isGroup = it.type === "policy" || it.type === "group" || names.indexOf(it.name) >= 0;
      if (isGroup) {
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

  $config.getSubPolicies(groupName, function (text) {
    log("getSubPolicies 原始返回=" + String(text || "(空)").slice(0, 600));
    var items = policyItems(text);
    if (!items.length) {
      log("节点为空，退出");
      $notification.post(
        "AI 落地自动切换",
        "策略组「" + groupName + "」没有可用节点",
        "getSubPolicies 返回：" + String(text || "空").slice(0, 60) +
        " · 现有策略组：" + names.slice(0, 6).join(" / ")
      );
      return $done();
    }
    log("解析到 " + items.length + " 项 · 类型=" + items.map(function (it) { return it.type || "?"; }).join(","));
    collectNodeNames(items, function (nodes) {
      log("节点数=" + nodes.length + " · 前 10 个=" + nodes.slice(0, 10).join(" | "));
      start(nodes);
    });
  });
})();
