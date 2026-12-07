# 中国大学 MOOC 中英字幕导出

在课程的「课件」页选择一节课或整个单元，导出英文 TXT，或将英文与中文译文逐句配对，保存为无时间戳的 TXT。选择单节课还可下载原始英文 SRT。课程视频需要自带英文字幕。

[安装或更新油猴脚本](https://raw.githubusercontent.com/x2146/mooc-subtitles/main/mooc-subtitles.user.js)

## 使用

1. 安装 Tampermonkey，打开上方链接并确认安装。如果以前手动粘贴过脚本，请通过该链接更新一次。
2. 登录中国大学 MOOC，打开课程的「课件」页，点击右下角「慕课字幕」，选择单元和课次。
3. 点「导出英文 TXT」即可下载原文。需要翻译时，展开「翻译 API 设置」，填写兼容 Chat Completions 的地址、模型名及密钥并保存，然后点「翻译并导出 TXT」。

API 地址可填服务商的基础路径（如 `https://api.example.com/v1`）或完整的 `/chat/completions` 地址。本机服务支持 HTTP，免密服务可留空 API Key。油猴会在首次访问自定义域名时提示授权。设置保存在油猴的脚本存储中；翻译请求会将选中的字幕发送到所填的服务地址。

## 翻译与预览

翻译默认开启流式输出，已有的地址、模型和密钥会继续使用。每收到一个完整句对，面板就显示英文原句与简体中文译文。可以向上翻阅，也可以收起面板继续翻译。接口仅支持普通响应时，请关闭「流式输出」并保存。

「推理强度 · effort」默认为「模型默认」。选择具体档位会把相应的 `reasoning_effort` 传给 Chat Completions 接口。可用档位取决于模型，服务商不支持该参数时请选择「模型默认」。

引擎会拆分一条字幕中的多个句子，尽量沿句末分批，并把批次前后的字幕作为上下文。模型可将属于同一句的相邻片段合并。脚本按原文编号检查译文，遇到格式错误或输出长度不足时，将当前批次拆小重译一次。已完成的批次会在当前页面缓存。完整校验后，所选课次会合并导出为无时间戳的中英对照 TXT。

## 维护

提交遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/v1.0.0/)，例如 `fix(export): handle empty subtitle tracks`。按 [SemVer](https://semver.org/lang/zh-CN/) 递增脚本头部的 `@version`。发布前运行 `node --check mooc-subtitles.user.js`，将版本提交推送至 `main`，并在同一提交创建对应的 `vX.Y.Z` 标签。油猴通过上方固定地址检查新版。
