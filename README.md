# 声场 · 局域网音频

把 iPhone、Android、Windows、macOS 或 Linux 上的浏览器用作麦克风或播放器。在飞牛 fnOS（Debian）上部署一次，所有设备访问同一个地址。一个设备可以同时收发声音。不同播放器可以听不同的麦克风，并独立调节每一路的音量。

## 在飞牛部署

在 NAS 上打开 SSH，进入本项目目录，运行 `cp .env.example .env`，然后编辑 `.env`。

| 配置 | 值 |
| --- | --- |
| `NAS_IP` | NAS 的固定局域网 IPv4 地址，例如 `192.168.1.20` |
| `AUDIO_HOST` | 设备打开网页时使用的主机名，通常与 `NAS_IP` 相同。若填写主机名，需在局域网 DNS 中解析到 NAS |
| `HTTPS_PORT` | 网页端口，默认 `8443` |
| `PAIR_CODE` | 加入声场时的共享配对码 |
| `LIVEKIT_API_KEY`、`LIVEKIT_API_SECRET` | 各运行一次 `openssl rand -hex 24`，填入两个独立值 |

```sh
docker compose up -d --build
```

也可以在飞牛 Docker 的项目界面使用此目录及 `compose.yaml`，并提供同样的环境变量。入口示例为 `https://192.168.1.20:8443/`。NAS 防火墙需要允许局域网访问 HTTPS 端口、UDP `7882` 和 TCP `7881`。信令经 Caddy 代理，在打开页面的同一地址建立连接。基础部署在局域网内即可运行，无需将这些端口映射到公网。

如果旧版本在 Firefox 开麦或切换路由后反复重连，更新项目后运行 `docker compose up -d --build` 和 `docker compose restart livekit`。LiveKit 保留默认编解码器用于浏览器协商，网页会话仅授权发布麦克风音轨。

### 首次安装局域网证书

默认 Caddy 使用局域网 CA。运行下列命令导出**公开根证书**，通过已有的可信方式传到各设备并导入系统的受信任根证书。Firefox 如使用自己的证书库，需在 Firefox 中导入。保留 Compose 的 `caddy_data` 卷可以在重启后继续使用同一 CA。

```sh
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./lan-audio-ca.crt
```

iPhone 安装证书描述文件后，在「设置 → 通用 → 关于本机 → 证书信任设置」中启用对此根证书的完全信任。Safari 应能正常加载网页并弹出麦克风授权。安卓系统的证书安装菜单因厂商而异。已有受信任域名和证书时，可在 Caddy 绑定该证书并把域名解析到 NAS，让设备直接访问。 [Apple 证书信任说明](https://support.apple.com/zh-cn/102390)

通过局域网 IP 访问时，容器内的 Caddy 使用 `AUDIO_HOST` 为未发送 SNI 的浏览器选择证书。若旧配置报 `SSL_ERROR_INTERNAL_ERROR_ALERT`，请更新 `deploy/Caddyfile` 后运行 `docker compose restart caddy`。用 IP 访问时，`.env` 中的 `AUDIO_HOST` 应与访问的 NAS IP 一致，证书可继续使用同一个 `caddy_data` 卷中的根证书。

## 使用

1. 点击「连接设备」显示二维码。让各设备打开同一网页，填写各自的设备名和同一个配对码。知道配对码的设备可管理同一声场中的路由和音效。
2. 在发送端点「开启麦克风」，在接收端点「在此播放」。接收端使用系统当前的扬声器、耳机或蓝牙输出。
3. 任意已加入的设备都可在「音频路由」里选择播放设备，勾选它要听的音源。关闭勾选断开一路，拉到 `0%` 静音一路。默认没有路由。系统会阻止同设备返听，以及经两台或多台设备绕回原音源的路由。
4. 在「麦克风音效」里选择音源。升降调范围为 `−12` 至 `+12` 半音，时长保持不变。混响提供小房间、大厅两种空间，可调强度或一键恢复原声。效果在麦克风所在的浏览器应用，所有接收端听到相同的处理结果。

电脑上的网页音频与其他应用一起经系统混音。这里的播放设备指打开了网页的设备。锁屏、后台及来电可能中断手机浏览器采集，回到页面后可重新开启。WebRTC 的各个播放端独立缓冲，同一空间的多台外放可能听到时间差。即使只配一条单向路由，附近麦克风也可能拾取扬声器声音。手机当麦克风时，建议只开手机麦克风和电脑播放，并用耳机监听。出现尖啸时可直接停止播放。

## 开发

需要 Bun。安装依赖和构建前端后，用 Compose 启动整套服务，也可以分别运行 `bun run start` 和 LiveKit 二进制。直接运行应用时可用 `RTC_URL` 指向浏览器能访问的 LiveKit 地址，例如 `ws://127.0.0.1:7880`，并同时配置 `PAIR_CODE`、`LIVEKIT_API_KEY`、`LIVEKIT_API_SECRET`。桌面浏览器把 `localhost` 视作安全环境；其他设备应通过 HTTPS 连接。

```sh
bun install --frozen-lockfile
bun run check
bun run build
```

控制服务保存当前设备在线状态、路由和音效。设备短暂掉线可重连并复用选择，设备离线 45 秒后会清理它的路由。控制服务重启后重新配对。
