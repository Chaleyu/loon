/*
 * 地理位置查询（Loon Generic）
 * 感谢并修改自 https://raw.githubusercontent.com/KOP-XIAO/QuantumultX/master/Scripts/geo_location.js
 *
 * 原脚本是 QuantumultX 任务脚本（api.ip.sb + HTML 面板），这里改为 Loon 通用脚本：
 * 用 $httpClient 经当前节点请求 api.ip.sb，再用 $notification 以纯文本展示。
 * 运行方式：策略页长按某个节点 -> 地理位置查询
 */
(function () {
  var env = (typeof $environment !== "undefined" && $environment) ? $environment : {};
  var params = env.params || {};
  var node = params.node || "";

  function flag(cc) {
    if (!cc || String(cc).length !== 2) return "";
    return String(cc).toUpperCase().replace(/./g, function (c) {
      return String.fromCodePoint(127397 + c.charCodeAt(0));
    });
  }

  $httpClient.get({
    url: "https://api.ip.sb/geoip?t=" + Date.now(),
    timeout: 8000,
    headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" }
  }, function (err, resp, data) {
    if (err) {
      $notification.post("地理位置查询", node, "查询失败：" + (err.error || String(err)));
      return $done();
    }
    var d = null;
    try { d = JSON.parse(data); } catch (e) { d = null; }
    if (!d) {
      $notification.post("地理位置查询", node, "返回无法解析：" + String(data || "").slice(0, 120));
      return $done();
    }
    var cc = d.country_code || d.country || "";
    var lines = [
      "IP: " + (d.ip || "-"),
      "ISP: " + (d.isp || d.organization || d.asn_organization || "-"),
      "地区: " + (cc ? cc + " " + flag(cc) : "-"),
      "城市: " + [d.city, d.region].filter(function (v) { return v; }).join(", ") || "-",
      "节点: " + (node || "-")
    ];
    $notification.post("地理位置查询", "", lines.join("\n"));
    $done();
  });
})();
