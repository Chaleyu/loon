/*
 * Loon Generic 脚本：节点「入口 / 落地」查询
 * 参考 xream/scripts 的 surge/modules/network-info/net-lsp-x.js 中 Loon 分支的取数方式：
 *   入口  <- $environment.params.nodeInfo.address
 *   节点名 <- $environment.params.node
 *   落地  <- 经当前节点请求 IP 库
 * 结果会合并写入 $persistentStore 的 node_landing，供 ai-exit-optimize.js 的优选结果对照
 * 运行方式：策略页长按某个节点 -> 节点落地查询
 * 作者：chale
 */
(function () {
  var env = (typeof $environment !== "undefined" && $environment) ? $environment : {};
  var params = env.params || {};
  var nodeInfo = params.nodeInfo || {};
  var node = params.node || "当前节点";
  var entrance = (nodeInfo && (nodeInfo.address || nodeInfo.server || nodeInfo.host)) || "";
  var STORE = "node_landing";

  var pending = 1 + (entrance ? 1 : 0);
  var exitInfo = null;
  var entranceInfo = null;
  var failed = [];

  function parse(text) {
    try { return JSON.parse(text || "null"); } catch (e) { return null; }
  }

  function info(d) {
    if (!d || typeof d !== "object") return null;
    var cc = d.country || d.country_code || d.country_name || "";
    var city = [d.city, d.region].filter(function (v) { return v; }).join(", ");
    var asn = d.asn ? (/^AS/i.test(String(d.asn)) ? String(d.asn) : "AS" + d.asn) : "";
    var org = d.org || d.organization || d.isp || d.asn_organization || "";
    if (asn && org && String(org).indexOf(asn) === 0) org = String(org).slice(asn.length).trim();
    var ip = d.ip || d.query || "";
    return {
      ip: ip, country: cc, city: city, org: [asn, org].filter(function (v) { return v; }).join(" ")
    };
  }

  function text(i) {
    return i ? [i.ip, i.country, i.city, i.org].filter(function (v) { return v; }).join(" · ") : "";
  }

  function merge(patch) {
    if (typeof $persistentStore === "undefined") return;
    var all = {};
    try { all = JSON.parse($persistentStore.read(STORE) || "{}") || {}; } catch (e) { all = {}; }
    var old = all[node] || {};
    for (var k in patch) { if (Object.prototype.hasOwnProperty.call(patch, k)) old[k] = patch[k]; }
    all[node] = old;
    var keys = Object.keys(all);
    if (keys.length > 200) {
      keys.sort(function (a, b) { return (all[a].ts || 0) - (all[b].ts || 0); })
        .slice(0, keys.length - 200)
        .forEach(function (k) { delete all[k]; });
    }
    try { $persistentStore.write(JSON.stringify(all), STORE); } catch (e) {}
  }

  function finish() {
    pending -= 1;
    if (pending > 0) return;

    var lines = [];
    if (entrance) lines.push("入口: " + (text(entranceInfo) || entrance));
    if (exitInfo) lines.push("落地: " + text(exitInfo));
    if (!lines.length) lines.push(failed.length ? "查询失败: " + failed.join(" / ") : "没有取到信息");

    merge({
      ip: exitInfo ? exitInfo.ip : "",
      country: exitInfo ? exitInfo.country : "",
      city: exitInfo ? exitInfo.city : "",
      org: exitInfo ? exitInfo.org : "",
      entrance: entrance || "",
      entranceCountry: entranceInfo ? entranceInfo.country : "",
      entranceOrg: entranceInfo ? entranceInfo.org : "",
      ts: Date.now()
    });

    $notification.post("节点落地 · " + node, "", lines.join("\n"));
    $done();
  }

  function get(url, callback) {
    $httpClient.get({ url: url, timeout: 8000, headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" } }, function (err, resp, data) {
      if (err) return callback(null);
      callback(parse(data));
    });
  }

  get("https://ipinfo.io/json?t=" + Date.now(), function (d) {
    exitInfo = info(d);
    if (exitInfo) return finish();
    get("https://api-ipv4.ip.sb/geoip?t=" + Date.now(), function (d2) {
      exitInfo = info(d2);
      if (!exitInfo) failed.push("落地");
      finish();
    });
  });

  if (entrance) {
    var target = encodeURIComponent(entrance);
    get("https://ipinfo.io/" + target + "/json?t=" + Date.now(), function (d) {
      entranceInfo = info(d);
      if (entranceInfo) return finish();
      get("https://api-ipv4.ip.sb/geoip/" + target + "?t=" + Date.now(), function (d2) {
        entranceInfo = info(d2);
        if (!entranceInfo) failed.push("入口");
        finish();
      });
    });
  }
})();
