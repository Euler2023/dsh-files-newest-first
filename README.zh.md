# 文件：从新到旧排序

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：让 Web GUI 的工作区文件树**按修改时间从新到旧**显示。每一层目录里文件按 mtime 降序排列，文件夹仍按名称排在前面。

> English version: [README.md](README.md)

## 为什么这样实现

右侧「文件」面板的标签页主体可能被别的插件整体替换——[dsh-yinji（隐几）](https://github.com/Landau1994/dsh-yinji) 就会这样做，而它的替换实现并不渲染内置的头部动作槽位。因此「在头部加一个按钮」不是文件树功能的可靠落点。本插件改为：

- 只依赖稳定的 DOM data 属性识别两种树：内置 `ui-sidebar-files`（`li[data-files-entry][data-files-path]`）与 yinji（`li[data-dsh-yinji-entry][data-dsh-yinji-path]`），不依赖 CSS module 哈希类名；
- 修改时间来自共享的 `workspaceFiles.stat` 远程：本地文件后端的 freshness token 内嵌 `mtimeNs`（`dev:ino:size:mtimeNs:ctimeNs`），`fs-sandbox` 原样透传；
- `sessionId` 取自会话作用域的 `conversation.composer.dock` 槽位标准属性，不碰私有服务、不读页面状态；
- 排序用 CSS flex `order` 作用于 React 已经渲染的行（不搬动 DOM 节点，不与 React 协调冲突），并由文档级 MutationObserver 在树出现、刷新、展开目录时自动重排；
- 对每个可见目录挂 `workspaceFiles.changes` 监视：文件**同名覆盖**时（例如重新生成的图，行仍然存在、没有新增 DOM 节点）只要 mtime 变化，就立即失效该目录的 mtime 缓存并重排到顶部；
- 同时限制开销：变更事件先去抖合并成一次排序，排序不会重叠执行，最多 8 个 stat 请求同时在途，stat 失败时沿用上一次已知的 mtime。这样一次出图不会变成「每个事件 × 每个文件」的请求风暴，传输失败时也不会把整层退化成名称顺序。watch 结束后会自动重开，窗口重新获得焦点或恢复可见时会重新检查可见目录。

`workspaceFiles.stat` 对目录会返回 `workspace-file/not-regular-file`，这正是「文件夹保持名称顺序」的由来；stat 失败的文件按路径排在最后。

## 环境要求

- DeepSeek Harness Web GUI（`web` profile）；
- 无构建步骤、无运行时依赖。

## 安装

```bash
git clone https://github.com/Euler2023/dsh-files-newest-first.git
```

然后在对应 profile 的 Harness 会话里，把该目录作为 bundle 安装（例如 `plugin_manager` 的 `install_bundle`，参数为绝对包路径），随后刷新一次网页。

包名为 `@local/files-newest-first`，从本地 checkout 安装，不发布到 registry。

## 行为与限制

- 常开：没有开关，因此不依赖任何头部槽位；想恢复名称顺序请移除或禁用本 bundle。
- 只影响每层目录内的文件顺序，文件夹保持名称顺序在前。
- 修改时间按路径缓存数秒；收到目录变更事件时会立即清掉该目录的缓存。若所在载体不支持目录监视，则退化为由 DOM 变化驱动排序，同名覆盖后可能需要刷新（或有新行出现）才会重排。
- 排序逻辑已用 jsdom 同时模拟两种树验证（`node test/simulate.mjs`，需要 Harness checkout 里的 `jsdom`），并做了实时槽位检查；最终渲染依赖浏览器页面。

## 文件

| 路径 | 作用 |
| --- | --- |
| `index.js` | Host 半部分；bundle 行在此解析（无宿主行为）。 |
| `client.js` | 浏览器半部分：识别树、取 mtime、排序。 |
| `cordis.patch.yml` | 插入插件行的 bundle 补丁。 |
| `locale/en.json`、`locale/zh.json` | Plugins 页展示元数据。 |
| `icon.svg` | 插件图标。 |
| `test/simulate.mjs` | 排序逻辑的 jsdom 模拟测试。 |

## 许可证

MIT，见 [LICENSE](LICENSE)。
