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

  function countryOf(text) {
    var d = null;
    try { d = JSON.parse(text); } catch (e) { return null; }
    if (!d || typeof d !== "object") return null;
    return d.country || d.country_code || null;
  }

  function ipOf(text) {
    var d = null;
    try { d = JSON.parse(text); } catch (e) { return null; }
    return (d && (d.ip || d.query)) || null;
  }

  function cityOf(text) {
    var d = null;
    try { d = JSON.parse(text); } catch (e) { return ""; }
    return (d && (d.city || d.region)) || "";
  }

  function orgOf(text) {
    var d = null;
    try { d = JSON.parse(text); } catch (e) { return ""; }
    if (!d) return "";
    var asn = d.asn ? (/^AS/i.test(String(d.asn)) ? String(d.asn) : "AS" + d.asn) : "";
    var org = d.org || d.organization || d.isp || d.asn_organization || "";
    if (asn && org && String(org).indexOf(asn) === 0) org = String(org).slice(asn.length).trim();
    return [asn, org].filter(function (v) { return v; }).join(" ");
  }

  function storeMerge(name, patch) {
    if (typeof $persistentStore === "undefined") return;
    var all = {};
    try { all = JSON.parse($persistentStore.read(STORE) || "{}") || {}; } catch (e) { all = {}; }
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

  var original = null;
  try { original = $config.getSelectedPolicy(GROUP); } catch (e) { original = null; }

  $config.getSubPolicies(GROUP, function (text) {
    var nodes = [];
    try { nodes = JSON.parse(text || "[]"); } catch (e) { nodes = []; }
    nodes = (nodes || []).filter(function (n) { return typeof n === "string" && n; });

    if (!nodes.length) {
      var groups = [];
      try {
        var cfg = JSON.parse($config.getConfig() || "{}");
        groups = (cfg.all_policy_groups || []).map(function (g) {
          return typeof g === "string" ? g : (g && (g.name || g.policyName));
        }).filter(function (g) { return g; });
      } catch (e) { groups = []; }
      $notification.post(
        "AI 落地自动切换",
        "策略组「" + GROUP + "」不可用",
        groups.length
          ? "现有策略组：" + groups.slice(0, 6).join(" / ") + (groups.length > 6 ? " …" : "")
          : "请先在配置 [Proxy Group] 添加：AI 出口 = select,美国节点"
      );
      return $done();
    }

    var start = Date.now();
    var index = 0;
    var tested = 0;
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
      us.sort(function (a, b) { return a.ms - b.ms; });
      if (us.length) {
        var best = us[0];
        $config.setSelectPolicy(GROUP, best.name);
        $notification.post(
          "AI 落地自动切换",
          "已选中 " + best.name,
          "US " + best.city + " · " + best.ms + "ms · 检测 " + tested + "/" + nodes.length +
          (other.length ? " · 非美 " + other.length : "") + warn
        );
      } else {
        if (original) $config.setSelectPolicy(GROUP, original);
        $notification.post(
          "AI 落地自动切换",
          "本轮没测到美国节点",
          "已恢复「" + (original || "原选择") + "」· 检测 " + tested + "/" + nodes.length +
          (other.length ? " · 其他地区 " + other.slice(0, 5).join(",") : "")
        );
      }
      $done();
    }

    function next() {
      if (index >= nodes.length || Date.now() - start > MAX_MS) return finish();

      var name = nodes[index++];
      var changed = false;
      try { changed = $config.setSelectPolicy(GROUP, name); } catch (e) { changed = false; }
      if (!changed) return next();

      setTimeout(function () {
        probe(0, function (country, ms, data) {
          tested++;
          var ip = ipOf(data);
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
  });
})();
