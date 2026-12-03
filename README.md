# 围城 · 宝塔 Git 自动部署

使用原仓库 `git@github.com:anqing-myh/Siege.git` 的 `main` 分支，不需要新仓库、构建或打包。流程：**本地 push → GitHub Push Webhook → 宝塔 Git 插件拉取 → 部署后脚本检查依赖、测试并重启围城**。

围城立足独立站点 `siege.xuantiangame.com`，主站不需要重启。专家是规则 AI；点击通玄或主动加载复盘分析后才下载唯一现役模型 `xuantian_04.onnx`。下载期间规则 AI 代打。当前分支仅保留现役 ONNX 和两个小型 ONNX Runtime 加载脚本；旧权重和本地 WASM 大文件只留在 Git 旧提交中。首次部署使用深度 1 的浅克隆，避免传输旧提交里的大文件。普通全量 clone 即使工作树里没有旧文件，也可能下载它们的 Git 对象。

## 1. 首次推送与宝塔克隆

先在本地审核、提交项目改动，再运行 `git push origin main`。宝塔终端以 root 执行：

```bash
git --version
id www
command -v flock
ss -lnt '( sport = :3400 )'
test ! -e /www/wwwroot/siege.xuantiangame.com || ls -la /www/wwwroot/siege.xuantiangame.com
```

3400 不应有监听记录；不要将其加入公网安全组。部署目录应为空或由 Git 插件新建。如果私有仓库需要新密钥，优先使用宝塔 Git 插件的专用 SSH 密钥管理。也可在插件实际运行用户的终端创建新密钥（已有同名文件就跳过，不要覆盖；示例用于 root）：

```bash
install -d -m 0700 /root/.ssh
test -e /root/.ssh/siege_deploy || ssh-keygen -t ed25519 -C baota-siege -f /root/.ssh/siege_deploy -N ''
cat /root/.ssh/siege_deploy.pub
```

把 **公钥** 加到 Siege 仓库 **Settings → Deploy keys**，不要勾选写权限。首次 SSH 连接核对 [GitHub 官方主机指纹](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints)后再确认：

```bash
ssh -i /root/.ssh/siege_deploy -o IdentitiesOnly=yes -T git@github.com
GIT_SSH_COMMAND='ssh -i /root/.ssh/siege_deploy -o IdentitiesOnly=yes -o BatchMode=yes' git ls-remote --heads git@github.com:anqing-myh/Siege.git main
```

`ssh -T` 提示认证成功时也可能返回 1；`git ls-remote` 应返回 main 的提交哈希。宝塔可优先使用已有的「网站 → 添加站点 → Git 部署」入口，无需为了本项目额外安装 Git 管理器。界面位置及是否支持浅克隆、导入现有仓库、部署后脚本和 Webhook 取决于面板版本。仓库 URL、分支和目标路径与下方命令相同。只在该界面能设置浅克隆（深度 1）时让它执行首次克隆；否则先在终端克隆，不要在面板里重复执行全量克隆。以下命令使用上面配置的 SSH 密钥，从已推送精简提交的 main 拉取：

```bash
APP=/www/wwwroot/siege.xuantiangame.com
GIT_SSH_COMMAND='ssh -i /root/.ssh/siege_deploy -o IdentitiesOnly=yes -o BatchMode=yes' git clone --depth=1 --single-branch --branch main --no-tags git@github.com:anqing-myh/Siege.git "$APP"
git -C "$APP" rev-parse --is-shallow-repository
find "$APP/frontend/models" "$APP/frontend/ort" -maxdepth 1 -type f -print
du -sh "$APP/.git"
```

应输出 true，且模型目录只有 xuantian_04.onnx，ort 目录只有 JS 和 MJS。公开仓库也可用 HTTPS clone，省去 SSH 密钥设置。若先前已全量克隆，浅 clone 不会就地缩小旧副本；备份后用新的空目录浅克隆，再切换站点目录。面板能导入已有仓库时，直接导入该浅克隆目录；不能导入时，先用同一个目录建立普通站点，不要选会重新 clone 的操作。

## 2. 创建独立后端服务

仍在宝塔终端以 root 执行。已有的 Node 26 和 Nginx 够用，不用安装 ONNX Runtime。

```bash
APP=/www/wwwroot/siege.xuantiangame.com
git -C "$APP" log -1 --oneline
test -f "$APP/deploy/siege.service" && test -f "$APP/backend/package-lock.json"
install -d -m 0700 /etc/siege
test -e /etc/siege/siege.env || install -m 0600 "$APP/backend/.env.example" /etc/siege/siege.env
install -m 0644 "$APP/deploy/siege.service" /etc/systemd/system/siege.service
systemctl daemon-reload
bash "$APP/deploy/after-pull.sh" && systemctl enable siege.service
systemctl status siege.service --no-pager
```

不要同时在宝塔 Node 项目管理器再开一个围城进程。环境文件在 Git 目录外；没有 SSO 密钥时可正常游客游玩。部署脚本每次重启围城，内存房间和游戏登录会话会清空，建议选择低峰推送。Git 自动部署不是原子切换：插件先更新工作区，后运行脚本；脚本失败不会自动回滚 Git。

## 3. 域名、HTTPS 与 Nginx

域名控制台为 `siege` 添加指向服务器公网 IP 的 A 记录；宝塔为子域名建立独立站点，签发 HTTPS 证书，启用 HTTP→HTTPS。站点根目录是 **`/www/wwwroot/siege.xuantiangame.com/frontend`**，不能是仓库根目录。

把 [Nginx 配置](deploy/nginx-locations.conf) 合并到该站点的 HTTPS server 块。替换重复的 `root`、`index`、`location /`，保留面板管理的证书和 ACME 配置；不要另套覆盖这些 location 的站点伪静态/全站反代。此配置只开放列出的静态文件和后台路由。检查：

```bash
NGINX=/www/server/nginx/sbin/nginx
"$NGINX" -t && "$NGINX" -s reload
curl -fsS https://siege.xuantiangame.com/healthz
curl -fsSI https://siege.xuantiangame.com/nn_worker.js
curl -fsSI https://siege.xuantiangame.com/models/xuantian_04.onnx
curl -s -o /dev/null -w '%{http_code}\n' https://siege.xuantiangame.com/ort/ort-wasm-simd-threaded.wasm
```

Worker 应有 COOP/COEP 头；模型应有长缓存；本地 WASM 路径应返 404，再用两个浏览器验证开房和加入。Nginx 配置和 systemd unit 不是每次钩子自动安装；这两个基础设施文件变更时需按本节和上节手动应用。

## 4. 配置 GitHub Push Webhook

在宝塔站点已有的 Git 部署设置里，或在支持导入上述浅克隆的 Git 插件里，给 Siege 的 `main` 配置 **部署后脚本**，脚本需以 root 执行：

```bash
bash /www/wwwroot/siege.xuantiangame.com/deploy/after-pull.sh
```

在 GitHub 仓库 **Settings → Webhooks → Add webhook** 填宝塔生成的 HTTPS 回调 URL，选择 `application/json`，只订阅 `Just the push event`，使用插件支持的随机密钥。不要为了收 Webhook 敞开管理面板端口，也不要使用面板密码充当密钥。如果站点自带 Git 部署没有导入现有仓库，或不支持部署后脚本 / 安全的 HTTPS 回调，不要让它重新全量克隆。可以先手动更新（下方命令），再根据面板提供的能力配置 Webhook；只有 git pull 不会自动重启 Node。

手动更新的备用命令（在宝塔终端；只更新这个浅克隆，不使用 --unshallow）：

```bash
APP=/www/wwwroot/siege.xuantiangame.com
GIT_SSH_COMMAND='ssh -i /root/.ssh/siege_deploy -o IdentitiesOnly=yes -o BatchMode=yes' git -C "$APP" pull --ff-only
bash "$APP/deploy/after-pull.sh"
```

推一次 main 或重放已有 **push** 投递，核对 GitHub Recent Deliveries、宝塔部署日志以及：

```bash
git -C /www/wwwroot/siege.xuantiangame.com log -1 --oneline
systemctl is-active siege.service
journalctl -u siege.service -n 40 --no-pager
curl -fsS https://siege.xuantiangame.com/healthz
```

## 5. 可选：启用玄天账号

用主站实际运行账号及账号库路径，在主站项目目录登记一次（若已登记，无需再次添加）：

```bash
cd /www/wwwroot/xuantiangame
runuser -u www -- env AUTH_DB_FILE=/实际路径/accounts.sqlite /www/server/nodejs/v26.13.1/bin/node scripts/manage-auth.js client:add siege https://siege.xuantiangame.com/auth/callback 围城
vi /etc/siege/siege.env
systemctl restart siege.service
```

把生成的密钥填入 `XUANTIAN_CLIENT_SECRET`，不提交 Git、不贴聊天。测试登录、退出和联机房间身份。主站首页游戏卡片不会因登记客户端而自动出现。

## 6. 可选：将来把模型迁到 OSS / CDN

目前模型约 4.50 MB，从游戏站下载；WASM 约 14.85 MB，已由浏览器从固定版本的 jsDelivr 直下并校验哈希。无需重复配置 WASM 的 CDN。

若想减少模型源站出口：在对象存储上传 ONNX，使用带版本的对象名；配置公开 HTTPS **只读**访问和 CORS，允许来自 `https://siege.xuantiangame.com` 的 GET/HEAD，启用长缓存。可在前面绑定自己的 CDN 域名；中国大陆节点以云厂商的备案及域名接入要求为准。然后将 `frontend/nn_worker.js` 的 `MODEL_URL` 改成新资源的绝对 HTTPS URL 后提交，以浏览器实测 CORS、模型加载和缓存。不要把 OSS 密钥放进前端，也不要用短期签名链接做静态公开模型 URL。确认 CDN 路径稳定后可关闭站内模型路由。本仓库不自动开通对象存储或 CDN。

## 7. 围城战绩库与主站展示约定

上线前在宝塔 root 终端运行 `install -d -m 0700 -o www -g www /var/lib/siege`，然后再推送触发部署。生产默认在 `/var/lib/siege/matches.sqlite` 自动初始化 SQLite；不用安装或启动数据库服务，也不改主站已有的账号库。自定义 `SIEGE_DB_FILE` 时请提前建立父目录并给服务用户写权限。数据库和 WAL 不进入仓库；用 SQLite 在线备份功能备份，不直接复制正在使用的单个数据库文件。

围城按用户 ID 入库，通过已有 Siege 客户端密钥异步同步主站 `POST /api/game/siege/matches`。游客不入库；本地双人不记战绩。人机是在浏览器对战，重放只能证明走法合法，不用于天梯。联机使用服务器权威盘面。个人主页按专家、通玄、联机分别展示累计统计与最近 20 局，各保存最近 3 局完整棋谱。已有账号战绩自动按难度拆分；已清除的棋谱不能恢复。

个人主页仅对玄天账号开放。登录态 `GET /auth/records` 返回 `rating`、全模式 `averageAreaDiff`、`areaGames`，以及 `modes.<模式>` 下的分模式统计和最近对局。每条对局包括 `outcome`、`ratingDelta`、`selfArea`、`opponentArea` 和 `finishReason`。认输、超时或断线判负按服务器最后确认的棋盘结算：负方 1 格，胜方为 49 减双方都无法到达的封闭格数，再减负方的 1 格。面积差为己方减对手，有面积的对局（含按此规则结算的新局）都纳入平均。无面积的旧局不参与面积平均，此前已上报主站的记录不重发。

给主站：继续用 `season=alltime`，沿用现有上报格式。计分局的 `players[].ratingDelta` 为本局实际变化，`players[].details` 新增 `ranked`、`ratingAfter`（围城结算后分数；不计分则为 null）和 `finishReason`（正常终局为 null）。主站档案仍按 `mode/difficulty` 分三组。当前分建议取按实际比赛时间排序的最新计分局的 `details.ratingAfter`，没有时为 1200；不要用对局入库时间判断最新，也不要把旧休闲局重新计分。

## 8. 联机天梯

- 联机大厅提供「复盘分析」和「作者日志」；对局结束后也可在房间点「复盘分析」。玄天账号的快速匹配和好友房棋谱保存在 SQLite，关闭房间后仍可从大厅查看；游客棋谱保存在当前浏览器。最近 3 份有着法的棋谱与最近 20 条战绩分别留存；新版会保存认输、超时或断线结算前已有的着法，不补录旧局。
- 玄天账号可快速匹配；房号房间也支持游客。双方都用玄天账号时计分，游客参与及人机不计分。初始 1200，已有分数和旧局记录不重算。分出胜负时，服务器把未取整的基础 Elo（K=32）乘以 `1 + 0.02 × 双方终局面积差绝对值`，不设 20 格封顶。平局算法不变。只对转移分取整一次，负方最低扣到 0 分；两人的分差变化之和为 0，同一局不会重复结算。
- 联机不可重开。快速匹配和好友房均使用每步 30 秒、每人每局额外 3 分钟的计时规则。当前玩家用完步时才消耗自己的局时，不能累积没用完的步时；局时和步时都耗尽即超时判负。天梯主动退出按认输结算；首次断线有 30 秒恢复机会，等待期间暂停棋钟，恢复后接着计时。同局再次断线且对方在线则判负；双方都断线且未及时恢复不计分。当前房间和匹配队列在进程内，服务重启中止未完成对局，不扣分；建议避开活跃对局时段部署。
- `GET /auth/leaderboard` 公开返回参加过计分对局的前 100 名，只返回昵称和榜单指标，不暴露账号 ID。榜单统计覆盖上榜玩家的所有已记录联机局（含历史未计分局）。已配置 `location ^~ /auth/` 的宝塔站点不必新增反代。推送部署后可用 `curl -fsS https://siege.xuantiangame.com/auth/leaderboard` 验证。
