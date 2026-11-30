/*
 * Loon Generic 脚本：节点「入口 / 落地」查询
 * 参考 xream/scripts 的 surge/modules/network-info/net-lsp-x.js 中 Loon 分支的取数方式：
 *   入口  <- $environment.params.nodeInfo.address
 *   节点名 <- $environment.params.node
 *   落地  <- 经当前节点请求 IP 库
 * 运行方式：策略页长按某个节点 -> 节点落地查询
 * 作者：chale
 */
(function () {
  var env = (typeof $environment !== "undefined" && $environment) ? $environment : {};
  var params = env.params || {};
  var nodeInfo = params.nodeInfo || {};
  var node = params.node || "当前节点";
  var entrance = (nodeInfo && (nodeInfo.address || nodeInfo.server || nodeInfo.host)) || "";

  var pending = 0;
  var entranceText = "";
  var exitText = "";
  var failed = [];

  function finish() {
    pending -= 1;
    if (pending > 0) return;
    var lines = [];
    if (entrance) lines.push("入口: " + (entranceText || entrance));
    if (exitText) lines.push("落地: " + exitText);
    if (!lines.length) lines.push(failed.length ? "查询失败: " + failed.join(" / ") : "没有取到信息");
    $notification.post("节点落地 · " + node, "", lines.join("\n"));
    $done();
  }

  function parse(text) {
    try { return JSON.parse(text || "null"); } catch (e) { return null; }
  }

  function fmt(d) {
    if (!d || typeof d !== "object") return "";
    var cc = d.country || d.country_code || d.country_name || "";
    var city = [d.city, d.region].filter(function (v) { return v; }).join(", ");
    var asn = d.asn ? (/^AS/i.test(String(d.asn)) ? String(d.asn) : "AS" + d.asn) : "";
    var org = d.org || d.organization || d.isp || d.asn_organization || "";
    if (asn && org && String(org).indexOf(asn) === 0) org = String(org).slice(asn.length).trim();
    var ip = d.ip || d.query || "";
    return [ip, cc, city, [asn, org].filter(function (v) { return v; }).join(" ")]
      .filter(function (v) { return v; })
      .join(" · ");
  }

  function get(url, callback) {
    $httpClient.get({ url: url, timeout: 10, headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" } }, function (err, resp, data) {
      if (err) return callback(null);
      callback(parse(data));
    });
  }

  // 落地：经当前节点（节点菜单运行时的上下文）查出口 IP
  pending += 1;
  get("https://ipinfo.io/json?t=" + Date.now(), function (d) {
    exitText = fmt(d);
    if (exitText) return finish();
    get("https://api-ipv4.ip.sb/geoip?t=" + Date.now(), function (d2) {
      exitText = fmt(d2);
      if (!exitText) failed.push("落地");
      finish();
    });
  });

  // 入口：节点服务器地址（可能是域名），用 IP 库反查归属
  if (entrance) {
    pending += 1;
    var target = encodeURIComponent(entrance);
    get("https://ipinfo.io/" + target + "/json?t=" + Date.now(), function (d) {
      entranceText = fmt(d);
      if (entranceText) return finish();
      get("https://api-ipv4.ip.sb/geoip/" + target + "?t=" + Date.now(), function (d2) {
        entranceText = fmt(d2);
        if (!entranceText) failed.push("入口");
        finish();
      });
    });
  }
})();
