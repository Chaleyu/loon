# loon

个人自用的 Loon 分流规则与插件，持续维护。

## 目录

| 路径 | 说明 | 规模 |
| --- | --- | --- |
| `rules/AI.lsr` | AI 服务分流（ChatGPT / Claude / Gemini / Copilot / Perplexity / Grok 等） | 124 条 |
| `rules/Google.lsr` | Google 分流 | 714 条 |
| `plugins/Google-Redirect.lpx` | 区域 Google 域名跳转、定位接口拦截、转发头清理 | — |
| `Google-Location-Guard.lpx` | Google 位置防护插件（自带一套 Google 规则） | 723 条内嵌 |
| `Loon_Auto_Select_Config.example.lcf` | 脱敏配置模板（证书需自行生成） | — |

## 订阅规则

Loon →「配置 → 规则 → 订阅规则」，按下表顺序添加（**越靠前优先级越高**）：

| 顺序 | 名称 | 订阅地址 |
| --- | --- | --- |
| 1 | AI | `https://raw.githubusercontent.com/Chaleyu/loon/main/rules/AI.lsr` |
| 2 | Google | `https://raw.githubusercontent.com/Chaleyu/loon/main/rules/Google.lsr` |

或直接写进配置文件：

```ini
[Remote Rule]
https://raw.githubusercontent.com/Chaleyu/loon/main/rules/AI.lsr, policy=美国手动策略, tag=AI, enabled=true
https://raw.githubusercontent.com/Chaleyu/loon/main/rules/Google.lsr, policy=兜底后备策略, tag=Google, enabled=true
```

> **AI 必须排在 Google 之前。** Google 的 `google.com`、`googleapis.com`、`DOMAIN-KEYWORD,google` 等通配规则天然包含 Gemini / NotebookLM / Antigravity 等子域；顺序靠后时，这些域名会先命中 Google 策略，AI 规则等于失效。

## 配置模板

`Loon_Auto_Select_Config.example.lcf` 是本地配置的脱敏版：

- `[Mitm]` 的 `ca-p12` / `ca-passphrase` 已清空（原文件是证书私钥与口令，不能公开）；
- `[Remote Rule]` 已按 **AI → Google** 的顺序接入本仓库规则，并替换掉原先指向 kelee 的 AI 订阅；
- 策略组、插件、`[General]` 等其余设置与本地文件一致。

用法：下载后在 Loon 里重新生成 CA 证书，把新的 `ca-p12` / `ca-passphrase` 填回 `[Mitm]`，再导入。

## 维护方式

- 按厂商分组，组内按 `DOMAIN` → `DOMAIN-SUFFIX` → `IP-CIDR` → `IP-CIDR6` → 逻辑规则 排序；
- 文件内不放 `policy`，策略由订阅项的 `policy=` 统一指定；
- IP 规则统一带 `no-resolve`，域名不会为匹配 IP 规则额外做 DNS 查询；
- 已按「文件内后缀覆盖」与「跨文件同域名」去重，具体记录写在各文件头部。

`Google-Location-Guard.lpx` 内嵌的是去重前的 723 条 Google 规则；如果已经订阅 `rules/Google.lsr`，两者二选一即可。

## 数据来源与许可

- `rules/AI.lsr`：重排自 [fmz200/wool_scripts](https://github.com/fmz200/wool_scripts) 的 `Loon/rule/AI.list`，数据版权归原作者（lodepuly、fmz200）。
- `rules/Google.lsr`：衍生自 [blackmatrix7/ios_rule_script](https://github.com/blackmatrix7/ios_rule_script) 的 Google 规则，按 **GPL-2.0** 分发，全文见 [LICENSE-GPL-2.0](LICENSE-GPL-2.0)。
- 插件与脚本：© chale。

## 不包含

真正在用的 `Loon_Auto_Select_Config.lcf` 仍有 MITM 证书私钥，**未纳入本仓库**（`.gitignore` 中忽略 `*.lcf`，仅放行 `*.example.lcf` 模板）。
