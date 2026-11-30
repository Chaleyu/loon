/*
 * Loon Generic 脚本：在「策略」页长按某个节点运行，查看该节点的落地信息
 * 作者：chale
 */
(function () {
  var env = (typeof $environment !== "undefined" && $environment) ? $environment : {};
  var params = env.params || {};
  var node = params.node || "当前节点";

  $httpClient.get({ url: "https://ipconfig.is/?t=" + Date.now(), timeout: 10 }, function (err, resp, data) {
    var body = "";
    if (err) {
      body = "查询失败：" + (err.error || String(err));
    } else {
      var d = null;
      try { d = JSON.parse(data); } catch (e) { d = null; }
      if (d) {
        body = [
          d.country || d.country_code || "",
          d.city || d.region || "",
          d.asn || d.org || d.isp || "",
          d.ip || d.query || ""
        ].filter(function (v) { return v; }).join(" · ");
      }
      if (!body) body = String(data || "").slice(0, 180);
    }
    $notification.post("节点落地", node, body || "无返回");
    $done();
  });
})();
