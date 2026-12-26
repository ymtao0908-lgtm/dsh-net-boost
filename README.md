# dsh-net-boost

给 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）用的 GitHub 加速插件：**测出哪条镜像线路真的稳定，把它用上，不通过就自动回滚。**

它解决的不是「下载慢」，而是一个更具体的问题——**镜像选错了，比没镜像更糟**。

## 症状

有些机器能连上 `github.com:443`，但 TLS 握手间歇性被丢弃。表现是 `git ls-remote https://github.com/<owner>/<repo>` 要跑 20–35 秒，而且经常直接失败。

DSH 在装任何一个 `github:` 插件之前，正是用这条命令做预检，超过 `githubConnectionTimeoutMs`（默认 5000 ms）就中止安装，报 `failedAt: 'spec-host'`。

所以握手慢不只是「下得慢」——**它会让 `github:` 插件根本装不上**。

## 做法

装一个 git URL 重写就够了：

```ini
[url "https://<mirror>/https://github.com/"]
    insteadOf = https://github.com/
```

pnpm 取 tarball 走的是 `codeload.github.com`，不匹配这个前缀，所以规范主机名、pnpm 记录的 integrity 与 commit 都不受影响。

难的是**选哪条**。镜像哪个快是按小时变的，而且一条镜像可能 `ls-remote` 答得完美、实际克隆一塌糊涂——有的会拿一个跳到广告域的 HTTP 重定向来回你，git 报 `unable to update url base from redirection`，每个安装都被它带坏。

于是这个插件的判据是「宿主自己的那条预检命令 + 一次真实浅克隆」，两关都过才算可用：

1. **第一轮**：10 条候选并行各测 1 轮 `git ls-remote`，答不出来的直接淘汰。
2. **第二轮**：幸存者再各跑若干轮，**每一轮都必须落在预算内**——一轮慢就出局，因为宿主恰好会在那一轮中止安装。
3. **克隆验证**：候选还得真的完成一次 `git clone --depth 1`（默认探 `octocat/Hello-World`）。只过前两轮、过不了这一轮的镜像，不会被推荐。

选出来后写进 `~/.gitconfig`，用**同一条预检命令**复核，复核不过就从备份回滚。

## 为什么不是一句「改 hosts」或者挂代理

- 改 hosts 只解决 DNS，解决不了握手被丢；而且它会把 GitHub 的 IP 钉死在一个可能很快就过期的地址上。
- 全局代理会改变 DSH 所有出站流量的性质（包括模型 API），出问题难归因。
- 这里只加一条 `insteadOf` 重写，范围就是 `https://github.com/` 这一个前缀，删掉那三行就等于没装过。

## 安全边界

- **只动托管块**。写入被包在成对标记里：

  ```
  # >>> dsh-net-boost (managed) >>>
  ...
  # <<< dsh-net-boost (managed) <<<
  ```

  `~/.gitconfig` 的其余内容一个字都不覆盖；每次改动前先整份备份。
- **测量与线上配置隔离**。探针跑在一个临时生成的 `GIT_CONFIG_GLOBAL` 上，既不受当前重写影响，也不会把当前重写带进测量结果。
- **git 不在 PATH 上也不会崩**。所有路由都注册在 try/catch 里，git 缺失时降级成一张只读状态卡，不会拦住 DSH 启动。
- **面板只调接口**。浏览器那半边只打下面四个路由，不碰 git、不碰 `~/.gitconfig`。

| 路由 | 作用 |
| --- | --- |
| `GET /plugins/dsh-net-boost/status` | git 版本、当前生效的重写、上一次测量/应用结果 |
| `POST /plugins/dsh-net-boost/probe` | 立刻重测全部候选 |
| `POST /plugins/dsh-net-boost/apply` | 应用某条镜像（id 走白名单） |
| `POST /plugins/dsh-net-boost/revert` | 撤掉加速重写 |

## 安装

DSH 需要 git 在 PATH 上，Node >= 20。

在插件页添加：

```
github:ymtao0908-lgtm/dsh-net-boost
```

或者手动往 profile 的 bundle 栈里追加这两行（和 `cordis.patch.yml` 装的时候做的事一样）：

```yaml
- id: dsh-net-boost
  name: 'dsh-net-boost'
```

装完在插件页的「GitHub 加速」卡片里点测量，通过后点应用。

## 可调项

全部是环境变量，都有默认值，不设也能跑：

| 变量 | 默认 | 含义 |
| --- | --- | --- |
| `DSH_NET_BOOST_BUDGET_MS` | `5000` | 单轮预算。要对齐宿主的 `githubConnectionTimeoutMs` |
| `DSH_NET_BOOST_ROUNDS` | `3` | 每个候选的总轮数（第一轮淘汰占 1 轮） |
| `DSH_NET_BOOST_TIMEOUT_MS` | `12000` | 单次 `git ls-remote` 的墙钟上限，比预算宽松，好把「刚好超预算」和「彻底挂住」区分开 |
| `DSH_NET_BOOST_CLONE_REPO` | `octocat/Hello-World` | 克隆验证用的小仓库 |
| `DSH_NET_BOOST_CLONE_TIMEOUT_MS` | `30000` | 克隆验证的墙钟上限 |
| `DSH_NET_BOOST_PROBE_REPO` | `GanyuanRan/Aegis` | 可达性探针用的仓库，只取其 refs 答得快，内容无关 |
| `DSH_NET_BOOST_GIT` | `git` | git 可执行文件路径（有些机器上 git 是 PATH 外的 shim） |

候选镜像清单在 `lib/index.js` 的 `MIRRORS` 里，可以自己加减。

## 已知边界

- 候选都是第三方公益镜像，**随时可能消失或变慢**。这个插件只能在你按测量的当下告诉你哪条能用，不能替你保证明天还能用。
- 测速通过 ≠ 大文件下载快。镜像可能有并发限制或限速，`ls-remote` 看不出来。
- 只处理 `https://github.com/`。`git@github.com:`（SSH）形态的依赖不受这条重写影响，需要另外配。

## English

A DSH (DeepSeek Harness) plugin that makes `github:` plugin installs survive a flaky TLS handshake to `github.com`. DSH preflights every GitHub install with `git ls-remote` and aborts at 5 s (`failedAt: 'spec-host'`), so an intermittent handshake drop makes plugin installation impossible rather than merely slow.

This plugin measures ten public GitHub mirrors with the host's own preflight command, requires **every** round to land inside the budget, additionally demands a real shallow clone (a mirror can answer `ls-remote` perfectly and still redirect the actual fetch), writes the winner as a git `insteadOf` rewrite inside a marked managed block in `~/.gitconfig`, verifies it with that same command, and rolls back from a backup if verification fails. Probing runs against an isolated `GIT_CONFIG_GLOBAL`, so measuring never depends on — or disturbs — the live config. pnpm still fetches tarballs from `codeload.github.com`, so canonical hosts and recorded integrity hashes are untouched.

MIT.
