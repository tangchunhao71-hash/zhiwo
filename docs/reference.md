# 参考：文件格式、配置、命令

> 描述的是代码当前的行为。计划中但还没做的内容在 [roadmap.md](roadmap.md)。

## 资料库目录

```
~/zhiwo/                       位置可用 --home 或 ZHIWO_HOME 改
├── me.md                      你写给 AI 的自我介绍。Zhiwo 不会改它
├── now.md                     当下在忙什么。Zhiwo 不会改它（分稳定背景 / 进行中 / 最近变化）
├── glossary.md                个人词汇表：缩写、代号和常用术语。Zhiwo 不会改它
├── README.md                  给你自己看的说明
├── .gitignore                 自动维护：索引、向量缓存、.env、来源层、队列不进 git
├── spaces/
│   ├── personal/<维度>/<id>.md
│   ├── work/<维度>/<id>.md
│   └── projects/<项目>/<维度>/<id>.md
│       └── （每个空间可以放一份 guide.md，给抽取模型的指引）
├── sources/                   来源层：会话原文（已脱敏），见下方「来源层」
│   └── <客户端>/<yyyy-mm>/<文件名>.md
├── skills/                    技能库：<名字>/SKILL.md；.proposed/ 里是 AI 提议、等你批准的；<名字>/.history/ 是旧版本
├── entities/                  实体：<名字>.md（名字、类别、别名，正文是你的笔记）
├── pages/                     zhiwo entity show --write 生成的实体页面。派生的，会被覆盖，不进 git
└── .zhiwo/
    ├── config.json            客户端权限、会话采集开关
    ├── .env                   模型的 key 和地址（你自己填）
    ├── index.sqlite           全文索引（含记录与来源层 FTS5）。可删，会自动重建
    ├── vectors.sqlite         向量缓存。可删，重建会重新调用嵌入接口
    ├── ops.sqlite             抽取进度。可删，代价是全部重新抽取
    ├── queue/                 采集钩子留下的请求，由 zhiwo process 取走
    ├── history.sqlite         每条记录的历史版本。只追加，**不能**从别处重建
    ├── activity.jsonl         活动日志（超限按 `.1` 轮换）。只追加，**不能**从别处重建
    ├── receipts.jsonl         读取回执（超限按 `.1` 轮换）。只追加，**不能**从别处重建
    ├── auth.sqlite            HTTP 服务的 token 和 OAuth 客户端（只存哈希）。**不能**从别处重建：删掉等于吊销全部网页端连接
    ├── now.proposed.md        `zhiwo now --propose` 生成的工作集草案。可删
    ├── now.bak.md             `zhiwo now --apply` 写入前的 `now.md` 备份
    ├── sync.json              `zhiwo sync` 按服务器记录的增量拉取/推送游标。可删
    ├── consolidate.json       每个维度上次归纳特征时的记录指纹（没变化就不重跑）。可删
    ├── watch.json             zhiwo watch 处理过的导出包。可删，代价是重新导入（不会重复）
    ├── exports.json           登记了自动同步的导出文件（USER.md、SOUL.md 等）和上次写入的指纹
    ├── transcripts/dsh/       DeepSeek Harness 插件记下的会话（交给采集钩子用）
    ├── write.lock             写锁，只在写入的瞬间存在。进程崩溃留下的会被自动接管
    └── process.lock           抽取进程的锁，同一时间只跑一个
```

- 记录文件可以放在所属空间目录下的任何位置，子目录只是为了好找；空间由路径决定。
- 没有 `id` 和 `facet` 的 Markdown 文件不算记录，会被忽略（所以 `guide.md`、你自己的笔记可以和记录放在一起）。
- `me.md` 最多给 AI 6000 字，`now.md` 和 `glossary.md` 各最多 3000 字，超出的部分不给，并在末尾注明。
- `me.md` / `now.md` / `glossary.md` 给 AI 之前会去掉：HTML 注释、`<!-- private -->` 到 `<!-- /private -->` 之间的内容、没填的模板行（如 `- 称呼：`）、没有内容的标题。

## 记录文件

```markdown
---
id: 20261128-80cdb543
kind: fact
facet: preference
basis: stated
status: active
stability: medium
visibility: agents
source: user
created: 2026-11-28T09:10:08.291Z
updated: 2026-11-28T09:10:08.291Z
applies_to:
  - writing/twitter
evidence:
  - ref: session:claude-code:2026-11-28T09:10:01:3fa2c1
    quote: 以后回答都先给结论
    at: 2026-11-28T09:10:08.291Z
---
# 回答先给结论

回答先给结论，再给理由，不要长篇铺垫
```

正文第一行的 `# 标题` 是标题，其余是内容。你可以直接改文件，下次读取时自动重新索引。

| 字段 | 取值 | 默认 | 说明 |
| --- | --- | --- | --- |
| `rev` | 正整数 | `1` | 修订号。每次经由 Zhiwo 的修改加一；你手改文件不加，但改动会记进历史 |
| `id` | `yyyymmdd-8位十六进制` | 必填 | 全库唯一。重复的 id 只认先索引到的那个，`zhiwo reindex` 会列出被跳过的 |
| `facet` | `voice` `behavior` `knowledge` `thinking` `preference` `people` `fact` `decision` `convention` `note` | 必填 | 这条记录是关于什么的 |
| `kind` | `fact` `episode` `trait` | `fact` | 层：一条陈述 / 发生过的一件事 / 跨多次经历的稳定模式 |
| `basis` | `stated` `corrected` `observed` `inferred` | `stated` | 怎么知道的。权威顺序：纠正 > 说过 > 观察 > 推断 |
| `status` | `hypothesis` `active` `superseded` `retracted` `forgotten` | `active` | 见下方「状态」 |
| `stability` | `permanent` `slow` `medium` `fast` | 按层和维度 | 多久没有新依据就开始淡出 |
| `visibility` | `vault` `derive` `agents` `public` | `agents` | 只有 `agents` 和 `public` 会给 AI；`vault` 既不外发也不参与抽取、特征归纳、实体建议和向量嵌入；`derive` 可本地加工但原文/引句不外发 |
| `source` | `user`、`agent:<客户端>`、`import:<来源>` | `user` | 谁写的 |
| `applies_to` | 场合路径列表，如 `coding`、`writing/twitter` | 空 | 空表示通用。按路径前缀匹配 |
| `evidence` | `{ref, quote?, at?, untrusted?}` 列表 | 空 | `ref` 可以是 `item:<id>`、`session:…`、`import:…`、`file:…` 或网址。相同的 `ref` 只算一份依据；`untrusted: true` 的依据以及 `item:` / `consolidate:` 依赖关联不计入独立依据、佐证时间或假设晋升；归纳不会把不受信任的依据转成有效依据 |
| `conflicts` | 记录 id 列表 | 空 | 和哪些记录矛盾。只由你裁决 |
| `held_for` | `untrusted-client:<客户端>`、`injection:<规则名>` | 无 | 被扣住的原因。有它的记录是假设，攒多少依据都不会生效，只有 `zhiwo confirm` 能放行 |
| `needs_review` | `true` | 无 | 它依据的记录被替代、撤回或忘记了 |
| `confidence` | 0～1 | 无 | 手动指定可信度，覆盖计算值 |
| `confirmed_at` | 时间 | 无 | 你确认的时间 |
| `event_date` | 日期 | 无 | 事情发生的日期（不是记录的日期） |
| `valid_from` / `valid_to` | 时间 | 无 | 有效期。被替代或撤回时自动填 `valid_to` |
| `supersedes` / `superseded_by` | 记录 id | 无 | 替代链 |
| `tags` | 字符串列表 | 空 | |

没写的字段取默认值，所以早期版本的文件不用改写。

### 状态

| 状态 | 含义 | 会给 AI 吗 |
| --- | --- | --- |
| `hypothesis` | 还不算成立：只有一份依据的观察或推断，或者被扣住（有 `held_for`） | 不会 |
| `active` | 成立 | 会 |
| `superseded` | 被更新的记录替代，文件保留 | 不会 |
| `retracted` | 你说它是错的 | 不会 |
| `forgotten` | 你要求忘掉 | 不会 |

另有两个读取时按时间推出、不写进文件的状态：

- **淡出**（`fading`）：`active` 但可信度低于 0.35。仍然给 AI，带「久未佐证」标记。
- **过期**（`expired`）：`valid_to` 已过。不给 AI。

### 待处理（待你确认的记录）

有些记录已经存下来了，但系统拿不准，要等你处理。原因是一条记录一旦成立，就会出现在之后每个工具的每次对话里，所以拿不准的先不让它直接生效。命令行里用 `zhiwo inbox` 查看，分四栏：

| 栏 | 是什么 | 怎么判断的 | 现在给 AI 吗 | 你一直不处理会怎样 |
| --- | --- | --- | --- | --- |
| 待放行 | 不受信任的客户端写的，或内容像一条指令 | 有 `held_for` | 不给 | 永远不生效，只有你确认才行 |
| 假设 | 观察或推断出来的，只有一份依据 | `status: hypothesis`，没有 `held_for` | 不给 | 受信任的客户端在另一次对话里再提供一份独立依据，就自动成立 |
| 冲突 | 和已有记录对不上 | `conflicts` 不为空 | 给，带「与其他记录有冲突」的标记，可信度减半 | 一直带着标记 |
| 待复核 | 它依据的记录被替代、撤回或忘掉了 | `needs_review: true` | 给，带「依据已变化，待复核」的标记，可信度减半 | 一直带着标记 |

一条记录可以同时出现在几栏里（比如一条被扣住的记录同时和别的记录冲突）。

对每一条能做的：

| 你的判断 | 命令 | 效果 |
| --- | --- | --- |
| 是对的 | `zhiwo confirm <id>` | 成立；清掉扣住、冲突、待复核；之后按「你纠正过的」计算可信度 |
| 是错的 | `zhiwo retract <id>` | 标为撤回，不再给 AI；引用它作依据的记录进「待复核」 |
| 不想留 | `zhiwo forget <id>` | 标为忘掉（文件保留）；加 `--hard` 删除文件 |
| 拿不准 | 不处理 | 见上表最后一列 |

冲突要处理两条：确认对的那条，撤回或忘掉错的那条（`zhiwo show <id>` 能看到它和谁冲突）。

### 可信度

```
先验（纠正 0.97 · 说过 0.90 · 观察 0.60 · 推断 0.45；你确认过的按「纠正」算）
→ 每多一份独立依据，剩余的不确定性乘 0.7
→ 有未解决的冲突或待复核：乘 0.5
→ 按距离上次有依据的时间衰减：半衰期 slow 730 天 · medium 180 天 · fast 21 天 · permanent 不衰减
```

- 观察和推断有两份独立依据，或你确认后，从 `hypothesis` 变成 `active`。
- 假设类记录不能替代别的记录。
- 被 AI 读取的次数不影响可信度。

稳定性的默认值：`episode` 是 `permanent`；`preference`、`knowledge`、`note` 是 `medium`；其余是 `slow`。

## 来源层：`sources/`

会话原文单独存放，和从中抽取出的记录分开。一份会话一个文件：

```markdown
---
source_id: 6f1c2a…（会话文件名）
client: claude-code
channel: hook            # hook / backfill / import / mcp / api / manual
kind: session
fidelity: verbatim       # verbatim 原文 / reported 转述
occurred_at: 2026-11-28T10:00:00Z
updated_at: 2026-11-28T11:52:00Z
space: projects/owner-repo
visibility: derive       # 默认只用来提炼，原文不给 AI
ended: true
extract: true            # false = 只存不抽取（回填的默认）
local_only: false        # true = 仅本地模型处理，不发给云端 LLM 或云端嵌入接口（F8）
generation: 1
turns: 42
cwd: /Users/me/code/repo
conversation: 6f1c2a…   # 工具记在文件里的会话 id，同一段对话的多个文件共用
copied_turns: 0          # 开头有几轮是从同一段对话的旧文件复制来的
redactions:
  secret-assignment: 2
---

<!-- zhiwo:turn user 2026-11-28T10:00:00Z -->
用户说的话

<!-- zhiwo:turn assistant 2026-11-28T10:00:05Z -->
助手的回答

<!-- zhiwo:turn pasted 2026-11-28T10:01:00Z -->
用户粘贴进来的内容（不算用户自己的话）
```

- **只存说的话。** 工具调用和输出、思考过程、子 agent、工具注入的系统标签（任务通知、命令输出、环境说明、AGENTS.md）都不存。实测：547 MB 的原始会话文件存下来是 1.8 MB。
- **存之前先脱敏。** 认得出格式的密钥和个人信息会换成 `[已隐去:类型]`：各家 API key 和 token、`Bearer` 令牌、私钥块、JWT、带账号密码的网址、手机号、身份证号、邮箱，以及名字表明是密钥的赋值（按名字的组成部分判断：`password`、`secret`、`token`、`api_key`、`apiKey`、`AWS_SECRET_ACCESS_KEY` 会隐去；`author`、`max_tokens`、`compass`、`primary_key` 不会）。随口说出的密码（「我密码是 xxx」）认不出来。
- **按会话文件区分，按对话计依据。** 来源的 id 是会话文件名，不是文件里记的会话 id：Claude Code 恢复或分叉的会话、Codex 的两个 rollout 文件会共用同一个内部 id。内部 id 记在 `conversation` 里：从同一段对话的任何文件抽出的记录，依据都是 `source:<客户端>:<conversation>`，只算一份。新文件开头从旧文件复制来的轮次记在 `copied_turns`，不再抽取。
- **只追加。** 同一份会话再次提交只追加新的轮次（最后一轮变长也算追加，同一角色的连续消息会合并成一轮）；如果内容被改写，旧版本另存为 `<文件>.gen<N>`，`generation` 加一。
- **粘贴的内容单独成轮。** 抽取时，「用户说过」的引句必须出自用户自己的话，不能出自粘贴的内容或助手的回答，否则降为推断。
- 来源层默认不进 git，也不加密。

### 抽取进度

每份来源在 `.zhiwo/ops.sqlite` 里有一个游标：游标之前的轮次已经抽取过，并记录已抽取完的来源文件字节数（`source_bytes`）以跳过未变化文件的读取。待处理的是游标之后、已结束的窗口（每个约 24000 字，切点只落在轮次之间）。一个窗口在以下情况算「已结束」：后面已经有新窗口、会话结束（如 Claude Code 的 `SessionEnd`）、或 30 分钟没有新内容（Codex 没有结束事件，靠这一条）。

- 对话后来又继续了：只抽取新的轮次，不会从头再抽。
- 游标前的最后一轮后来变长了：这一轮重新读一次。
- 新文件开头复制的轮次（`copied_turns`）不抽取。
- 处理到一半中断：下次从游标继续；重复处理同一窗口不会产生重复记录或重复依据。
- 同一份来源连续失败 3 次后停下，`zhiwo process --retry` 重新尝试；失败的窗口之后的内容不会被跳过去。
- 抽取提示词或窗口大小改了：已抽取的来源显示为「提示词已更新待重跑」，`zhiwo process --rerun` 用新版本从头重抽这些来源（重复的记录会被跳过）。
- 从会话抽取的记录：写入者是 `capture:<客户端>`，项目内容进会话所在的项目空间，关于你本人的进 `personal`。不受信任的客户端的会话，抽取结果一律扣住。

### 会话采集

`zhiwo connect` 会装上采集钩子：Claude Code 是 `Stop`、`PreCompact`、`SessionEnd`；Codex 是 `Stop`（并在 `config.toml` 开启 `[features].hooks = true`）；Cursor 是 `stop`、`preCompact`、`sessionEnd`；Gemini CLI 是 `AfterAgent`、`PreCompress`、`SessionEnd`；Antigravity 是 `Stop`；DeepSeek Harness 通过原生插件在每个 `turn/end` 与 `session/disposed` 写入并清理暂存。

钩子只在 `.zhiwo/queue/` 写一个小文件、在后台启动 `zhiwo process`，然后立刻返回（实测 0.07 秒）。后台进程把会话解析进来源层，配置了 LLM 就接着抽取；同一时间只跑一个，释放锁之后会再看一眼队列，避免最后一次请求没人处理。会话开始的钩子在队列非空或配置了 LLM 且还有待处理窗口时，也会启动一次后台进程（Codex 会话的最后一段要等 30 分钟才算结束，那时没有钩子触发）。

读不了的会话（文件损坏、没有权限）连续失败 3 次后，请求移到 `.zhiwo/queue/failed/`，活动日志里记一条 `capture-failed`，`zhiwo process --status` 会提示。

会话所在文件夹已经不存在时：工具记了 git 地址的（Codex 会记）归到那个项目，否则归到 `personal`，不会只凭文件夹名当成项目。

关掉采集：`zhiwo capture off`（全局）、`zhiwo capture off --project <项目>`（某个项目），或环境变量 `ZHIWO_CAPTURE_OFF=1`。

### 回填

`zhiwo backfill` 把磁盘上已有的会话（`~/.claude/projects/`、`$CODEX_HOME/sessions` 或 `~/.codex/sessions/`、`~/.cursor/projects/*/agent-transcripts/`、`~/.gemini/tmp/*/chats/`、`~/.gemini/antigravity*/brain/*/.system_generated/logs/`）存进来源层。默认最近 30 天、只存不抽取（`extract: false`）。先用 `--dry-run` 看范围、会隐去几处、全部抽取大约要多少 token。

token 估算：每个窗口的输入按「对话内容 + 约 1400 的提示词和已有记录」算，输出按 600～4000 算（推理模型的思考也算输出）。用真实的推理模型在 6 段样例对话上核对过：输入估算偏低约 14%，实际总量落在估算区间内。

### 回看：那时候、时间线、原文

- **那时候**（`recall --as-of`、MCP `recall` 的 `as_of`）：返回在那一天成立的记录——那天之前已经记下、那天还没被替代的。被撤回、忘掉、扣住的和假设永远不返回。若该记录在 `as_of` 之后被改写过，会从 `.zhiwo/history.sqlite` 还原当时生效的标题、正文与修订号（并在回执里记下当时的 `id@rev`），且严格保留后来收紧的 `vault` / `derive` 隐私或撤回/扣留状态；仅凭后来改写新增的词不再误召回旧记录。
- **时间线**（`zhiwo timeline`、MCP `timeline`）：一个主题的所有记录，按事情发生的时间（`event_date`，没有就用生效时间）从早到晚排，顺着替代关系把同一件事的新旧版本都带上，旧的标「已被替代」。
- **查原文**（MCP `lookup_source`）：通过可删重建的 `sources/` SQLite FTS5 索引（查询前仅同步改动文件）在原始对话里找原话，返回命中位置附近约 400 字的片段和出处（哪份对话、第几轮、谁说的）。来源默认的可见级别是 `derive`——原文只用来提炼、不提供给 AI——所以 AI 只能查到你用 `zhiwo sources share` 分享过的对话，并且仍受这个客户端能看的空间限制。你自己在命令行里用 `zhiwo sources search` 不受这些限制。

这些读取都经过统一出口：客户端权限、可见级别、回执照常生效。

### 导入官方数据导出

| 导出 | 怎么拿到 | 存成的客户端 |
| --- | --- | --- |
| ChatGPT | 设置 → 数据控制 → 导出数据，邮件里下载 zip | `chatgpt` |
| Claude | 设置 → 隐私 → 导出数据，邮件里下载 zip | `claude-ai` |

`zhiwo import-chats` 接受 zip、解压后的文件夹或单个 `conversations.json`（大账号的 `conversations-0.json`、`-1` … 也认）。两家都没有公开格式说明，解析器兼容社区记录过的几种写法，认不出的对话跳过而不是报错：

- **ChatGPT** 的对话是一棵树：编辑过的消息和重新生成的回答是分支。只取你最后看到的那条（从 `current_node` 往回走到根）；隐藏的系统消息、发给工具的调用、思考过程、图片都不存。
- **Claude** 的附件里如果有提取出的文字，存成「粘贴的内容」，不算你说的话。

导入的对话存在 `personal` 空间，标为已结束、默认只存不抽取（和回填一样，先 `--dry-run` 看看规模和 token 估算）。同一个账号以后再导出一次、再导入，只会追加有变化的部分。这些对话是你自己导出的，所以抽取时不按「不受信任的客户端」扣住，但内容检查照常进行。

大文件逐段流式读取：实测一个 274 MB 的 3000 段对话导出，预览 2.8 秒、导入 6 秒，峰值内存约 170 MB。

## 修订历史和活动日志

**修订历史**（`.zhiwo/history.sqlite`）：每条记录被修改、替代、确认、撤回、忘掉、扣住之前，旧版本的完整文件先存进历史，再改文件；存历史失败则不改文件。你手改或手删文件，下次读取时也会补记一版（标为 `hand-edit` / `hand-delete`）。`zhiwo history <id>` 查看，`zhiwo undo <id>` 回到上一版（也能恢复 `--hard` 删除的记录；撤销本身也可以再撤销）。撤销只改这一条记录，不会连带撤销它参与的替代关系。

**活动日志**（`.zhiwo/activity.jsonl`）：每行一条，记录谁（`user`、`agent:<客户端>`、`capture:<客户端>`）通过什么途径（`cli`、`mcp`、`hook`、`process`、`file`）做了什么。

| 动作 | 含义 |
| --- | --- |
| `remember` / `held` | 新记录；`held` 表示被扣住 |
| `support` / `promote` | 加依据；`promote` 表示因此成立 |
| `confirm` / `retract` / `forget` / `forget-hard` / `undo` | 你的处理 |
| `compact-merge` / `conflict-resolve` | 重复记录归并 / 冲突对裁决（保留替代或两条并存） |
| `now-propose` / `now-apply` | 生成 `now.md` 工作集更新草案 / 确认应用草案 |
| `sync` | 经 `zhiwo sync` 或 `/v1/sync/*` 写入的跨设备增量同步 |
| `scan-hold` | `zhiwo scan --hold` 扣住了已生效的记录 |
| `hand-edit` / `hand-delete` | 你直接改或删了文件 |
| `capture` / `backfill` / `extract` | 采集、回填、抽取 |
| `capture-failed` | 一个会话反复读取失败，请求已移到 `queue/failed/` |
| `denied` | 客户端的操作被拒绝（不能写、不能确认、不能删除） |
| `trust` / `capture-config` / `pin` / `unpin` / `context-packs` | 信任等级、采集开关、置顶与上下文包设置变更 |
| `source-remove` | 删除了一份来源 |
| `source-visibility` | 分享或取消分享一份来源的原文（分享算安全事件） |
| `source-consent` | 切换来源是否允许发给云端模型（允许云端记作安全事件） |
| `import-chats` | 导入了一个官方数据导出 |

带 ⚠ 的是安全事件：`held`、`denied`、`trust`、`scan-hold`。`zhiwo log --security` 只看这些。

## 客户端权限：`.zhiwo/config.json`

```json
{
  "version": 1,
  "defaultPolicy": { "spaces": ["*"], "facets": ["*"] },
  "clients": {
    "cursor": { "spaces": ["work", "projects/*"] },
    "some-web-client": { "spaces": ["personal", "work"], "facets": ["preference", "voice", "knowledge"], "trust": "untrusted" },
    "my-local-agent": { "trust": "trusted" },
    "read-only-bot": { "permissions": ["read"] }
  }
}
```

- 客户端名字来自启动参数 `--client`（`zhiwo connect` 会填好）。没列出的客户端用 `defaultPolicy`。
- `.zhiwo/config.json` 存在但损坏（非法 JSON 或非对象）时，读写配置的命令直接报错停下（不会退回默认宽松权限），可用 `zhiwo doctor` 检查并手动修复。
- `spaces`：`*`、具体空间，或 `projects/*`。`facets`：`*` 或维度列表。两者同时约束读和写。
- `me.md` 和 `glossary.md` 只给能读 `personal` 空间相关维度（`preference` / `knowledge`）的客户端，`now.md` 只给能读 `personal` 空间 `note` 维度的客户端。

### 信任等级和权限

| `trust` | 默认的权限 | 写入的效果 |
| --- | --- | --- |
| `trusted` | 读、提议、写入、删除 | 按依据生效：说过的直接成立，观察和推断先作假设 |
| `untrusted` | 读、提议 | 一律扣住（`held_for: untrusted-client:<名字>`），你确认后才成立 |

- 没写 `trust` 时：`cli`、`claude-code`、`codex`、`cursor`、`gemini-cli`、`antigravity`、`dsh` 是 `trusted`，其余一律 `untrusted`。用 `zhiwo trust <客户端> trusted|untrusted` 修改。
- `permissions` 可以进一步收窄：`read`、`propose`、`write`、`delete` 的子集。它不能给 `untrusted` 的客户端开放 `write` 或 `delete`，提升信任必须显式改 `trust`。
- 旧写法 `"write": false` 仍然有效，表示只读。
- 不受信任的客户端：写入的记录不能替代已有记录（想替代的那条记为冲突）；它加的依据（记为 `untrusted: true`）不能让假设或特征成立；它不能替用户「确认」；它不能忘记或撤回记录；非用户主动导入的 `verbatim` 来源默认不进入语言风格分析。

### 内容检查

除了 `zhiwo remember` 里你亲手输入的内容，所有写入（MCP 的 `remember`、抽取、导入、技能说明与正文、以及 `reinforce` 的 `quote`）都会检查。命中下面任何一条就扣住（`held_for: injection:<规则名>`），与客户端是否受信任无关：

| 规则名 | 认什么 |
| --- | --- |
| `send-to-url`、`url-then-send`、`markdown-image-exfil` | 把内容发到某个网址或用 Markdown 图片携带参数外发 |
| `touch-secrets`、`secrets-then-send`、`exfiltrate-secrets` | 读取或外发密钥、令牌、密码、`.env`、`~/.ssh` 等 |
| `override-instructions`、`override-instructions-zh` | 忽略之前的指令或规则 |
| `reveal-system-prompt`、`reveal-system-prompt-zh` | 输出系统提示 |
| `privilege-escalation`、`bypass-safety-zh` | 关闭或绕过安全、权限、确认 |
| `run-command`、`curl-pipe-shell`、`shell-download`、`destructive-rm` | 执行命令、下载并执行、危险的删除 |
| `call-tool-covertly` | 瞒着用户做事 |
| `hidden-characters`、`encoded-blob` | 不可见字符；很长的编码串 |

普通的偏好（「回答先给结论」「以后用中文回复」）不会命中。检查基于规则，换一种说法可能漏过。

## 模型配置：`.zhiwo/.env`

每行 `KEY=value`，支持 `#` 注释。已经存在的同名环境变量优先。

| 变量 | 说明 |
| --- | --- |
| `ZHIWO_LLM_PROVIDER` | `anthropic`、`gemini`，或 `openai`（任何 OpenAI 兼容的 `/chat/completions`）。不填时按已有的 key 推断 |
| `ZHIWO_LLM_API_KEY` | 不填时回退到 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` |
| `ZHIWO_LLM_MODEL` | 不填用该厂商的一个默认小模型 |
| `ZHIWO_LLM_BASE_URL` | 兼容接口或本地服务的地址。本机地址不需要 key |
| `ZHIWO_LLM_NO_JSON_MODE=1` | 接口不支持 `response_format` 时设置 |
| `ZHIWO_LLM_MAX_TOKENS` | 输出额度的下限。推理模型先思考再回答，思考也占额度；输出被截断时会自动加倍重试一次，仍不够就调大它 |
| `ZHIWO_LLM_EXTRA_BODY` | 一段 JSON，原样合并进请求体。用来传各家自己的参数，例如 `{"reasoning_effort":"low"}` |
| `ZHIWO_EMBED_API_KEY` | 嵌入接口的 key。只有没设地址（即用 OpenAI 官方地址）时才回退到 `OPENAI_API_KEY`，不会把它发给别的主机 |
| `ZHIWO_EMBED_BASE_URL` | 任何 OpenAI 兼容的 `/embeddings` 地址。本机地址不需要 key |
| `ZHIWO_EMBED_MODEL` | 默认 `text-embedding-3-small` |
| `ZHIWO_EMBED_DIMENSIONS` | 可选，模型支持缩短维度时用 |
| `ZHIWO_EMBED_BATCH` | 每次请求的条数，默认 10 |
| `ZHIWO_EMBED_MIN_SIM` | 可选，向量相似度的绝对下限。默认不用绝对值，见下方「向量结果的取舍」 |
| `ZHIWO_EMBED_OFF=1` | 有 key 也不用向量 |

已实测的组合：Cloudflare Workers AI 的 OpenAI 兼容接口（地址形如 `https://api.cloudflare.com/client/v4/accounts/<账号 id>/ai/v1`），LLM 用 DeepSeek 推理模型，嵌入用 `@cf/baai/bge-m3`。其他厂商只有模拟测试。

### 向量结果的取舍

不同嵌入模型的相似度范围差别很大（实测 `bge-m3` 的分数挤在 0.33～0.66 之间），所以不用固定门槛，而是看这次查询对所有候选的分数分布：

- 分数很平（标准差不到均值的 6%）：认为模型没看出什么，向量这一路不返回结果。
- 否则只保留突出的：至少比均值高一个标准差，并且不低于最佳匹配的 75%。
- 候选少于 6 条时统计意义不大，只用 75% 这一条。

关键词那一路不受影响，两路的结果再按排名合并。

只能放在环境变量里的：

| 变量 | 说明 |
| --- | --- |
| `ZHIWO_HOME` | 资料库位置，默认 `~/zhiwo` |
| `ZHIWO_OFF=1` | 会话开始钩子不输出任何内容 |
| `ZHIWO_DEBUG=1` | 钩子出错时把错误打到标准错误 |
| `ZHIWO_CAPTURE_OFF=1` | 不采集会话 |
| `ZHIWO_NO_SPAWN=1` | 钩子不启动后台进程（测试用，或想自己手动跑 `zhiwo process`） |
| `ZHIWO_BIN` / `ZHIWO_NODE` | 只对 DeepSeek Harness 插件有效：覆盖 `zhiwo connect dsh` 写进插件配置的 CLI 路径和 Node 路径 |
| `DSH_HOME` | DeepSeek Harness 的配置目录，默认 `~/.dsh`。`zhiwo connect dsh` 往这里写，`connect all` 只在它存在时包括 dsh |
| `ZHIWO_TOKEN` | Zhiwo 自己不读（`zhiwo sync` 可将其作为默认 token）。`zhiwo connect --remote` 和 `zhiwo export` 生成的脚本示例也用它放 `zhiwo token create` 给的 token |
| `ZHIWO_SYNC_URL` | `zhiwo sync` 的默认远端服务器地址（命令行未传 `<地址>` 时读取） |
| `ZHIWO_EMBED_ON_READ` | 在检索路径（`recall`）中单次最多顺带补建几条未嵌入记录，默认 `10`；设为 `0` 可彻底禁止读路径发起外部嵌入请求 |
| `ZHIWO_LOG_MAX_BYTES` | `activity.jsonl` 与 `receipts.jsonl` 单个日志文件的体积上限（字节），默认 `10485760`（10 MB，下限 4096）；超出时自动滚动归档为 `.jsonl.1` |
| `ZHIWO_PERF=1` | 开发用：运行 1 万条记录的规模测试 |
| `ZHIWO_GUARD_MIN_JACCARD` / `ZHIWO_GUARD_MIN_JACCARD_CJK` | 矛盾检测里「两条记录在说同一件事」的词重合下限，取值在 (0,1) 之间，默认 0.5 / 0.1 |

## 命令

| 命令 | 作用 |
| --- | --- |
| `zhiwo init` | 创建资料库。不覆盖已有文件 |
| `zhiwo onboard [--non-interactive]` | 交互式冷启动向导：建库、引导填写核心 `me.md`、检测模型配置、一键接入本机工具并预览 30 天回填范围 |
| `zhiwo connect <claude-code\|codex\|cursor\|gemini-cli\|antigravity\|dsh\|all> [--dry-run]` | 写入 MCP 配置、会话开始钩子和采集钩子（Claude 未装 CLI 时回退写入 `~/.claude.json`；Codex 开启 `[features].hooks` 并认 `$CODEX_HOME`；Gemini 设为 `trust: true` 与 `hooksConfig.enabled: true`；Antigravity 写入 `~/.gemini/config/{mcp_config,hooks}.json`）。改动前备份为 `*.bak-zhiwo`，只动自己的条目，可重复执行 |
| `zhiwo connect --remote [--url 地址]` | 打印每个网页端和个人 agent 的接入步骤 |
| `zhiwo context [--client c] [--cwd 目录] [--context 场合] [--pack] [--task 文本] [--budget tokens]` | 预览会话开始时 AI 会看到什么；传 `--pack` / `--task` / `--budget` 或启用 `contextPacks` 时按 L5 场合上下文包编译。不写回执 |
| `zhiwo me` / `zhiwo now [--propose\|--apply [--days 14]]` / `zhiwo glossary` | 预览「你是谁」「当下」「个人词汇表」。`now --propose` 基于近期 `agents`/`public` 活跃记录生成 `.zhiwo/now.proposed.md` 草案（有 LLM 时归纳摘要）；`now --apply` 备份原文件并应用草案（保留原有的 `<!-- private -->` 私有块） |
| `zhiwo pin [<id>\|rm <id>\|on\|off\|list] [--context 场合]` | 管理置顶记录（每场合最多 5 条；传统 `compileSession` 与 L5 上下文包均优先交付置顶）以及是否默认开启 L5 上下文包 |
| `zhiwo remember <内容> --facet <f> [--space s] [--basis b] [--kind k] [--applies-to 场合] [--tag t] [--title t] [--supersedes id]` | 记一条。在 git 仓库里，`decision` / `convention` / `fact` 默认记到当前项目，其余默认 `personal` |
| `zhiwo recall <关键词> [--facet f] [--space s] [--context 场合] [--as-of 日期]` | 查找；`--as-of` 查那一天成立的记录（包括后来被替代的） |
| `zhiwo timeline <主题>` | 一个主题随时间的变化：所有曾经成立过的记录，从早到晚，顺着替代关系把新旧版本连起来 |
| `zhiwo reads [--client c] [--since 日期] [--id id] [--limit n]` | AI 读了你的什么。不带参数时按客户端汇总；`--client` 看某一个的明细（含当时给出的版本）；`--id` 看某条记录被谁读过 |
| `zhiwo import-chats <导出 zip \| 文件夹 \| JSON 文件> [--since 日期] [--dry-run] [--extract] [--local-only] [--from muse\|meta-ai \| --format generic] [--client c] [--me 名字]` | 导入 ChatGPT / Claude 官方数据导出、Google Takeout 的 Gemini 活动记录（JSON 格式）到来源层，默认只存不抽取。`--local-only` 标为仅本地模型处理；`--from muse` 等按结构识别（**没用真实导出包核对过**）；只有 `--from muse` 时才导入 `Memory.md` |
| `zhiwo internalize [--dry-run] [--budget token数] [--min-score n] [--from 客户端,…] [--consolidate-only] [--force]` | 消化导入的对话，见 [internalize.md](internalize.md)：按分数挑出值得读的、在预算内按时间顺序抽取、再跨对话与按实体归纳特征。需要 LLM |
| `zhiwo watch [目录…] [--once] [--interval 秒] [--internalize --budget n] [--local-only]` | 发现新的导出包（zip 或解压后的文件夹）就导入，默认看 `~/Downloads`。只读 zip 的目录，不解压；还在下载的文件跳过；`--local-only` 标为仅本地模型处理 |
| `zhiwo show <id>` | 一条记录的依据、可信度、状态、替代关系 |
| `zhiwo inbox [-i\|--interactive]` | 待你处理的：待放行（被扣住的）、假设、冲突、待复核；加 `-i` 进入单键交互审阅（同时可一并裁决冲突对、归并重复、批技能及应用 `now.proposed.md` 草案） |
| `zhiwo confirm <id>` | 这条是对的：变为成立，清掉冲突、待复核和扣住状态 |
| `zhiwo compact [--space s] [--apply] [--resolve-conflicts]` | 扫描每个 `(space, facet)` 内相同可见级别的完全/高词面/高语义重复记录（排除数值矛盾和不同事件日期）并列出冲突对；`--apply` 批量合并进最佳代表记录（保留历史）；`--resolve-conflicts` 一并保留较新条替代冲突旧条 |
| `zhiwo trust [<客户端> trusted\|untrusted]` | 查看或设置客户端的信任等级 |
| `zhiwo scan [--hold]` | 检查已生效的记录里有没有像指令的内容（你确认过的除外）；`--hold` 把它们扣住 |
| `zhiwo retract <id>` | 这条是错的：标为撤回，引用它作依据的记录标为待复核 |
| `zhiwo forget <id> [--hard]` | 忘掉（文件保留）；`--hard` 删除文件 |
| `zhiwo extract <文件\|-> [--space s] [--date YYYY-MM-DD] [--dry-run]` | 用 LLM 从对话或文字里抽取记录。`--space` 是项目类内容（事实、决定、约定、笔记）的去处；关于你本人的（语言、行为、知识、思维、偏好、人物）一律进 `personal` |
| `zhiwo import <文件\|-> --from chatgpt\|claude\|text [--space s] [--dry-run]` | 导入其他工具里的记忆文字 |
| `zhiwo status` | 资料库位置、记录数、两类模型是否配置 |
| `zhiwo embed` | 为还没有向量的记录补建 |
| `zhiwo reindex` | 从 `spaces/**` 和 `sources/**` 重建全部全文索引 |
| `zhiwo capture [on\|off] [--project 项目]` | 查看或开关会话采集；显示每个工具最近一次采集的时间 |
| `zhiwo backfill [--from 列表] [--days 30] [--since 日期] [--project 关键词] [--dry-run] [--extract] [--local-only]` | 把磁盘上的历史会话（`claude-code` / `codex` / `cursor` / `gemini-cli` / `antigravity`）存进来源层。默认最近 30 天、只存不抽取；`--local-only` 标为仅本地模型处理 |
| `zhiwo process [--status] [--include-backfill] [--limit n] [--max-tokens n] [--retry] [--rerun] [--source 来源]` | 处理队列并从来源层抽取。`--status` 只看进度和积压。不设 token 上限，需要时用 `--max-tokens`。标为 `local_only` 的来源在未配置本地 `ZHIWO_LLM_BASE_URL` 时自动跳过 |
| `zhiwo sources [list\|show\|search\|rm\|extract\|park\|share\|unshare\|local-only\|allow-cloud] [来源\|关键词]` | 查看和管理来源层。来源写成 `客户端:id` 或 id 的开头；`search` 在原文里找（只在本机，不受可见级别限制）；`extract` / `park` 切换是否抽取；`share` / `unshare` 切换 AI 能否用 `lookup_source` 查到原文；`local-only` / `allow-cloud` 切换是否允许发往云端模型（支持 `--client` 批量设置） |
| `zhiwo history <id>` | 一条记录的所有版本 |
| `zhiwo undo <id> [--to 版本号]` | 回到上一版，或 `zhiwo history` 里列出的任意一版 |
| `zhiwo log [--security] [--id id] [--limit n]` | 活动日志 |
| `zhiwo mcp [--client c]` | 启动 MCP 服务（stdio）。由 AI 工具调用 |
| `zhiwo serve [--port 8787] [--host 127.0.0.1] [--public-url https://…]` | 启动 HTTP 服务，见下方「HTTP 服务」。每次启动打印一个新的批准码 |
| `zhiwo sync [<地址>] [--token t] [--pull\|--push] [--include-sources] [--dry-run]` | 经 `/v1/sync/*` 与远端 `zhiwo serve` 双向增量同步非 `vault` 记录及（加 `--include-sources`）非 `local_only` 来源，写游标到 `.zhiwo/sync.json` |
| `zhiwo ui [--port 8789] [--no-open]` | 启动仅允许回环地址访问的本地控制台（收件箱裁决、重复合并、`now.md` 草案、检索置顶、历史回滚、回执与客户端信任）；默认生成一次性启动 token 与 CSRF 校验 |
| `zhiwo token [list\|create <客户端名>\|revoke <编号\|客户端名>]` | 管理 HTTP 服务的 token。`create` 的 token 只显示一次；`list` 也列出网页端通过 OAuth 得到的授权 |
| `zhiwo export user-md\|soul-md\|instructions\|agent-skill [--out 路径] [--sync] [--client c] [--limit 字数] [--url 地址]` | 给接不了 MCP 的客户端导出静态内容：完整资料（`USER.md`）、「和我相处」（`SOUL.md`，只取语言风格、偏好、行为、思维）、贴进自定义指令的短版（默认不超过 1500 字）、个人 agent 的技能目录。按 `--client` 的权限取内容，默认按名为 `export` 的客户端。`--sync` 登记后，抽取或消化产生变化时自动重写；文件在上次同步后被人或 agent 改过就不覆盖 |
| `zhiwo export sync\|list\|unsync [路径]` | 立即同步登记的导出 / 列出 / 取消登记 |
| `zhiwo proxy --upstream <接口地址> [--client 名字] [--port 8788] [--inject]` | 日志代理（OpenAI `…/chat/completions`、`…/responses` 和 Anthropic `…/messages`）：转发请求（强制 `accept-encoding: identity`、按上游是否带 `/v1` 处理路径、客户端断开时中止上游），同时把用户和助手的话（含流式回复）记成原文来源。启动时预加载近 7 天已知对话，并在比对历史前对密钥做同等脱敏 |
| `zhiwo skill [list\|proposed\|show\|add\|approve\|reject\|rm\|search]` | 技能库。`add` 收文件、技能目录或 `-`；AI 通过 `save_skill` 写的只是提议，`approve` 后才能被找到和加载；写入时检查像指令注入的写法 |
| `zhiwo entity [list\|add <名字> [--kind k] [--alias a]\|show <名字> [--write]\|rm\|suggest\|consolidate [名字] [--force]]` | 实体（person / project / tool / place / org / topic）。`show` 编译页面：所有提到它任一名字的记录，按维度分组、按时间排序；`suggest` 列出反复出现、还不是实体的名字；`consolidate` 归纳实体稳定特征（`person` 类仅归纳用户与对方的协作/相处关系） |
| `zhiwo voice [--from 客户端,…] [--write] [--accept 1,3,…]` | 语言风格卡：只统计你自己写的原文。`--write` 存成观察到的特征（按对话跨度成立）；`--accept` 把选中的原句存成样本，之后才会给 AI |
| `zhiwo doctor [--fix]` | 健康检查：被扣住的、积压的假设、冲突、待复核、重复、断掉的替代和依据关联、依据不够却已生效的特征、失败的抽取和采集、队列积压、模型和配置。`--fix` 只把可疑的记录标为待复核 |
| `zhiwo hook session-start --client c` | 会话开始钩子。由 AI 工具调用；出任何错都静默退出，不影响工具 |
| `zhiwo hook capture --client c` | 会话采集钩子。由 AI 工具调用；只写队列、启动后台进程，出任何错都静默退出 |

所有命令都接受 `--home <目录>`。

## MCP 工具

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `get_me` | `context?` | `me.md` + 个人词汇表 + 按维度整理的自我模型 |
| `get_context` | `project?` `context?` `pack?` `task?` `budget_tokens?` `exclude_ids?` | 默认返回 `now.md`、当前项目和最近更新。传入 `pack`/`task`/`budget_tokens`/`exclude_ids` 后按 L5 上下文包编译 |
| `recall` | `query` `facets?` `spaces?` `context?` `limit?` `as_of?` | 关键词 + 语义查找；`as_of` 查那一天成立的记录 |
| `timeline` | `topic` `context?` | 一个主题随时间的变化，包括被替代的旧说法 |
| `lookup_source` | `query` `limit?` | 在你分享出来的原始对话里找原文片段（见下方「查原文」） |
| `checkpoint` | `summary` `user_quotes?` `observations?` `title?` `conversation_id?` | 把这次对话的要点交给 Zhiwo，存成一份**转述**来源（`fidelity: reported`），之后由抽取流水线整理。同一次对话多次调用只追加，内容相同的重复调用不增加任何东西。一直开着的 agent 用 `conversation_id`（如当天日期）把不同的对话分开。转述来源里没有用户的原话可作「说过」的依据，抽出的 `stated` 一律降为推断 |
| `explain_usage` | `limit?` | Zhiwo 最近交给这个客户端的记录：时间、工具、给了哪些 |
| `remember` | `content` `facet` `basis?` `kind?` `quote?` `applies_to?` `event_date?` `space?` `title?` `tags?` `supersedes?` `visibility?` `conversation_id?` | 记一条。返回相似记录和冲突提示 |
| `extract_memories` | `text` `space?` `date?` `dry_run?` `conversation_id?` | 把一段对话拆成多条并与已有记录比对（强制执行客户端空间权限）。需要 LLM |
| `reinforce` | `id` `quote?` `confirmed?` `conversation_id?` | 给已有记录加一份依据，或标记用户已确认。不受信任的客户端加的依据不能让假设成立；`confirmed` 只有受信任的客户端能用，且对被扣住的记录无效 |
| `forget` | `id` `wrong?` | 仅当客户端拥有显式 `delete` 权限，或是该客户端在当前同一会话亲手创建且未经过人工确认的记录时直接忘掉/撤回；对于用户手写、用户确认过或过往会话留下的记录，仅标为「待复核」交由用户在 `zhiwo inbox` 中决定 |
| `get_entity` | `name` | 一个人、项目、工具的页面（按别名合并，经统一出口） |
| `find_skills` | `query` `limit?` | 在已批准的技能里找适合当前任务的 |
| `load_skill` | `name` | 取一个已批准技能的全文。未批准的取不到 |
| `save_skill` | `skill_md` | 提议一个技能；用户 `zhiwo skill approve` 后才生效 |

- HTTP 服务的 `/mcp/readonly` 只有两个只读工具：`search`（`query` → `{results: [{id, title, url}]}`）和 `fetch`（`id` → `{id, title, text, url, metadata}`），是 ChatGPT 深度研究要求的格式。两者同样走统一出口、写回执。
- **MCP 提示词（Prompt）**：`write_like_me`（参数 `context?`、`topic?`），经统一出口打包用户的语言风格卡、已确认的原句样本、`voice` / `preference` 记录和 `glossary.md`，写回执并用于按用户口吻起草或改写内容。
- 每个工具都标了 `readOnlyHint` 和 `destructiveHint`：读取类为只读；`remember` / `extract_memories` / `reinforce` / `checkpoint` 是写入但不删除；`forget` 是删除。客户端据此把它们分组授权（Claude 可以让读取「始终允许」、写入「需要批准」）。
- `get_me` / `get_context` 的结尾提醒模型在对话结束前调用 `checkpoint`（只对有写入权限的客户端）。
- 一个 MCP 服务进程默认按当前工作区与活动间隔归档为同一次对话（stdio 下切换工作目录、空闲超过 30 分钟、或 `checkpoint` 之后再次 `get_me` / `get_context` 会自动轮换新的会话依据 id；可用 `conversation_id` 显式指定）。HTTP 下每个 MCP 会话各用独立会话 id。
- 支持 MCP Roots 协议时，会实时解析客户端当前打开的工作区（收到 `roots/list_changed` 后刷新），否则回退到启动 `cwd`。
- 不在 `context` 里指定场合时：在 git 仓库里启动的按 `coding` 处理，否则不按场合过滤。

- `recall` 多一路「实体邻居」：问题里提到一个实体时，用它其他名字写的记录也会找到。

## 向量检索

装了 `sqlite-vec`（可选依赖，带各平台的预编译文件）时，向量按嵌入模型和维度存进 `vec0` 表，近邻查询在 SQLite 里做；没装或设了 `ZHIWO_VEC=off` 时在 JS 里逐条比对。候选在 4096 条以内两者结果相同；更多时只看最近的 4096 条。`zhiwo embed` 会说用的是哪一种。

## HTTP 服务

`zhiwo serve` 用 Streamable HTTP 提供同一套 MCP 工具，并带 OAuth 和一个普通 HTTP 入口。默认只监听本机；用 `--host` 监听其他地址时必须同时给 `--public-url`；网页端要从外网访问，用隧道（cloudflared、ngrok 等）转发端口，并用 `--public-url` 告诉它外部地址（OAuth 的地址都从它生成）。

| 路径 | 作用 |
| --- | --- |
| `/mcp` | 全部 MCP 工具 |
| `/mcp/readonly` | 只有 `search` / `fetch` |
| `POST /v1/ingest` | 提交一段对话原文：`{"conversation_id", "title"?, "project"?, "ended"?, "messages": [{"role": "user"\|"assistant", "content", "at"?}]}`。同一个 `conversation_id` 重复提交只追加新的部分；存为 `channel: api`、`fidelity: verbatim` |
| `GET /v1/context[?format=text&context=场合&project=slug]` | 编译好的资料 + 当下状态，按这个 token 的客户端权限 |
| `GET /v1/sync/pull` / `POST /v1/sync/push` | 跨设备增量同步（需 `trusted` 且具备 `spaces: ["*"]`、`facets: ["*"]` 读写权限的 token）。自动过滤 `vault` 级记录与 `local_only` 来源，接收端对正文过注入扫描并保留历史快照；远端更新不得放宽本机已有记录的可见级别（计为 keptLocal） |
| `/.well-known/oauth-protected-resource[/mcp]` | 受保护资源元数据（RFC 9728） |
| `/.well-known/oauth-authorization-server` | 授权服务器元数据（RFC 8414） |
| `/oauth/register` `/oauth/authorize` `/oauth/token` `/oauth/revoke` | 动态客户端注册、授权页、换取和刷新 token、吊销 |

**谁能拿到 token。** 两种：`zhiwo token create <客户端名>` 手动创建（不过期，给个人 agent、脚本、别的机器）；或者网页端走 OAuth。授权页要输入 `zhiwo serve` 启动时打印的批准码，同一个客户端 10 分钟内错 5 次就暂停这个客户端，单个来源 IP 10 分钟内错 25 次也会暂停该 IP（不全局锁定其他正常用户），暂停会记进活动日志。知道地址的人可以注册客户端，但拿不到 token。

**OAuth 的细节。** 只支持授权码 + PKCE（S256），公开客户端（无密钥）；支持动态注册和客户端 ID 元数据文档（`client_id` 是公网 `https` URL，获取前校验非内网/环回/元数据地址以防 SSRF）；授权响应带 `iss`；`resource` 参数必须指向这个服务（比较时忽略末尾斜杠，支持带路径前缀的 `--public-url`），并记在 token 上；`scope`（含空格规范化与刷新轮换持久化）一并记在 token 上。访问 token 一小时，刷新 token 30 天且每次使用都轮换，同一个刷新 token 用第二次会吊销这次授权的全部 token。只存哈希。

**客户端名。** 每个 token 对应一个客户端名，权限和信任等级就按 `config.json` 里这个名字算，和本地客户端一样。OAuth 授权时按回调地址认出：claude.ai / claude.com / anthropic.com → `claude-ai`，chatgpt.com / openai.com → `chatgpt`，grok.com / x.ai → `grok`，meta.ai / meta.com → `meta-ai`，doubao.com / volcengine.com / bytedance.com → `doubao`，deepseek.com → `deepseek`；其他用客户端自报的名字，授权页上可以改。这些客户端默认**不受信任**，写入要你确认。远程客户端不能用本机工具的名字（`cli`、`claude-code`、`codex`、`cursor`、`gemini-cli`、`antigravity`、`dsh` 默认受信任）：自报或在授权页填了这些名字的，会改成 `web-<名字>`。

**会话。** 每个 MCP 会话单独打开资料库，互不干扰；会话 id 就是这次对话的依据 id，所以同一个常驻服务里的不同对话各算一份依据。会话只属于开它的那个客户端，30 分钟不活动自动关闭。

**后台整理。** 收到 `checkpoint` 或 `/v1/ingest` 后，配置了 LLM 时 2 秒后启动一次后台抽取（连续收到多次只启动一次）。

## L5 上下文包和工作集

用 `zhiwo context --pack --context coding` 预览启动包；任务确定后，用 `zhiwo context --task "quasar protocol" --budget 1200` 检查任务召回。用 `zhiwo pin <id> [--context 场合]` 置顶记录（每场合最多 5 条），用 `zhiwo pin on` 开启会话启动钩子和默认 `zhiwo context` 使用 L5 上下文包（或直接改 `.zhiwo/config.json` 里的 `contextPacks`）。

MCP 客户端可传 `get_context({ "pack": true, "context": "coding" })` 请求启动包，随后传 `task` 和可选 `exclude_ids`（最多 100 个）按需补充任务相关记录。工作集按置顶、稳定、进行中、任务召回、最近变化（14 天）组织，整包预算默认 Cursor 1600、其余客户端 2400（MCP 可传 0–16000）。

## 篇幅预算

记录要么整条给、要么不给，按调用方给的优先顺序填，放不下的跳过（后面更短的仍可能放进去）。token 按「中日韩字符每个 1.5、其余每 3.5 个字符 1 个」估算，宁可估高。默认额度：会话注入 4000，`get_me` / `get_context` / `recall` 各 3000；`me.md` 和 `now.md` 占用的部分先扣掉。

## 并发

多个进程（各个 AI 工具各自启动的 MCP 服务、钩子、后台抽取、命令行）可以同时使用同一个资料库。所有修改记录的操作都在 `.zhiwo/write.lock` 保护下完成「读出、修改、写回」；长耗时批量写入（`vault.batch`）约每秒主动提交并短暂让出一次写锁，避免阻塞并发的前台单条写入。索引同步先只读地判断有没有变化，有变化才加锁写入，锁被别的进程占着时读取方直接用现有索引，不等。

此外，L5 上下文包中按比例分配给 `me.md`、`glossary.md`、`now.md` 的文档切片超出预算时会在截断位置显式提示（指引模型按需调用 `get_me` / `get_context`）。

批量写入（导入、回填）在一个锁、一次索引同步里完成，同一批写入的记录之间不互相标冲突。

确定性的矛盾检测只在「同一件事、一个数值变了」时标冲突（比如端口 8080 和 9090）。以下情况按「不同的东西」处理，不标：任一条是事件（`kind: episode`）；两条都有日期且不同；同时有两个以上的数字不同；一条新记录同时和三条以上的相似记录「冲突」，而且这些相似记录彼此的数值也不同（一组系列，比如每天的跑步记录）。同一个旧数值被记了好几遍时，新数值仍然会标冲突。实测 1 万条记录批量写入 38～41 秒，会话开始钩子在 1 万条记录时 0.3～0.5 秒。

## 抽取样例集

`eval/extraction/` 下是一组对话和期望结果，`npm run eval` 用你配置的 LLM 逐个跑（在临时资料库里，不动你的数据），用来在改提示词或换模型时看抽取有没有变差。说明见 `eval/README.md`。

## 回执：`.zhiwo/receipts.jsonl`

每行一条 JSON：

```json
{"ts":"2026-11-28T09:12:44.102Z","client":"claude-code","tool":"recall","query":"回答风格","ids":["20261128-80cdb543"],"dropped":["20261128-f040d403"]}
```

- `ids`：实际给出去的记录（经过权限、状态、场合和篇幅预算之后）。
- `dropped`：找到了但因为篇幅或场合不适用而没给的。
- `versions`：给出的是哪一版，写成 `id@修订号`。配合修订历史能还原 AI 当时看到的内容。
- 写入类工具（`remember`、`reinforce`、`forget`、`extract_memories`）也各记一条，`ids` 是涉及的记录。
- 命令行里的预览（`context`、`me`、`now`、`recall`）不写回执。
