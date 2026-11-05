# dsh-unified-model

**一次把所有会话的模型与思考程度切换成同一组值——一个控件，覆盖所有对话，思考强度一并生效。**

[English](README.md)

DeepSeek Harness 的模型选择是**会话级**状态。官方的「默认模型」只作用于**新建**会话，`/model` 弹窗只改**当前**会话——所以「一次把整段历史会话统一到一个模型 + 思考档位」官方没有这个能力。

本插件把缺的那个控件加在输入框那一行：

```
[⇉ 所有会话]  [ deepseek-v4.1-flash ▾ ]
              ^ 官方模型位，完全没被动
```

窗口变窄时按钮会收缩成只剩图标，把空间让回给模型位：

```
[⇉]  [ deepseek-v4.1-flash ▾ ]
```

两种形态都保留完整名称——按钮的 `title` 与 `aria-label` 都写着它的全称，所以只剩图标时也不会变成一个说不清是什么的按钮。

点开选供应商、模型、思考程度，再选范围：

| 选项 | 效果 |
| --- | --- |
| **全部会话** | 写入每一个能自己持有模型选择的会话 |
| **除当前会话外的其余会话** | 同上，但不动你正在看的这个会话 |
| **同时设为新建会话的默认值** | 额外写一次部署默认值，之后新建的会话也从它开始 |

批量执行时旁边实时显示 `已完成/总数`，跑完给出「更新了几个、本来就一致几个、失败几个」的结果。

## 为什么思考程度能一起写

很多「把模型应用到所有会话」的尝试停在模型上，觉得思考强度属于另一层、写不进去。事实并非如此：

- `sessionController.selectModel()` 接受 `{ provider, model, reasoningEffort? }`。
- 它提交的选择会作为 `model/selection` 事件**追加到会话日志**，而这事件的 schema **带 `reasoningEffort`**。
- `modelSelection` 投影会把它读回来，`selectionFor()` 在重启后据此恢复——所以强度是持久化的。

在本机实测确认，写入后的会话日志长这样：

```json
{"type":"model/selection","seq":4,"data":{"provider":"tencent-intranet","model":"deepseek-v4.1-flash-ioa","reasoningEffort":"max"}}
```

这也是本插件在判断「某个会话是不是已经一致」时，要同时比对 `provider`、`model` **和** `reasoningEffort` 的原因。只比前两项的实现会报告成功，却把思考强度悄悄漏掉。

## 范围与边界

| 情况 | 行为 |
| --- | --- |
| 普通会话 | **更新**——控件的目标 |
| 子代理会话 | **完全不动**。它们跟随父会话路由，宿主也拒绝给它们单独选模型。结果里单独计数，不会被误当成失败 |
| 已经就是目标选择的会话 | **跳过**，不写入。对已统一的历史再点一次是毫秒级返回 |
| 日志损坏或被其它进程锁住的会话 | 报为**失败**并带上宿主自己的原因，批量继续跑完其余会话 |

批量任务跑在**宿主**上而不是浏览器里，所以关掉页面不会中断。浏览器半边只负责发起和轮询进度。

## 工作方式

它不修改任何官方插件、不改会话日志、不碰投影缓存，只调用 GUI 的 `/model` 弹窗调的同一批公开 API：

```
sessionController.list({})               → 全部会话及其当前选择
sessionController.selectModel({ sessionId, provider, model, reasoningEffort })
sessionController.modelCatalog()         → 供应商分组，以及每个模型公布的思考档位
agentDefaultModel.saveSelection({ … })   → 需要时的部署默认值
```

因为写入走的是官方通道，会话选择始终是官方语义，卸载本插件后一切回到原样；官方以后改了这些方法名，最坏结果也只是本插件报错，其余功能照常。

四个路由都在 composition 的连接信任围栏之后：

```
GET  /unified-model/state    → 模型目录、默认值、每个会话的选择、当前运行
POST /unified-model/apply    → { provider, model, reasoningEffort?, scope, excludeSessionId? } → { runId }
GET  /unified-model/status   → 正在跑的那次，或上一次
POST /unified-model/default  → 写入部署默认值
```

### 先读后写

`selectModel` 会解锁并恢复每个冷会话，这是整个操作里最贵的一步。所以插件先从 `list()` 读出每个会话的选择，一致的直接跳过。在 55 个主会话的实测中：首次运行写入 36 个耗时 **2.7 秒**；紧接着重复一次，53 个被跳过，**56 毫秒**跑完。

### 先校验后写入

模型不存在、或模型不公布某个思考档位，都会让适配器拒绝请求。两项都在**动第一个会话之前**用 `modelCatalog()` 校验，所以一个笔误只会让这次请求失败，而不是挨个会话失败 60 次：

```
400 model-unknown       模型目录里没有 p/m
400 effort-unsupported  p/m 公布的是 low, medium, high, xhigh, max；ultra999 不在其中
```

界面里也只列出该模型真正公布的档位，两边不会各说各话。

## 安装

```sh
dsh plugin --profile <你的profile> add dsh-unified-model
```

或从本地检出安装：

```sh
dsh plugin --profile <你的profile> add link:/path/to/dsh-unified-model
```

装完需要重启应用——bundle 补丁层与客户端包都在启动时加载。

## 配置

没有。控件出现在输入框那一行，不需要任何设置。

## 环境要求

- DeepSeek Harness `0.2.0` 及以上。
- Web 界面（控件挂在输入框插槽里）。

## 开发

```sh
npm test      # node --test；覆盖选择读取与跳过规则
npm run check # 对两个半边做 node --check
```

`index.js` 是宿主半边（路由与批量），`client.js` 是浏览器半边（胶囊与面板），`test/selection.test.mjs` 钉住唯一真正要紧的判定：一个会话算不算「已经一致」。

## License

MIT
