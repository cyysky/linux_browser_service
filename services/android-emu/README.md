# Android Emulator (Docker) — server1

Docker 化的 Android 14 (API 34) x86_64 模拟器，用于在主机上开发/调试 Android web app 与应用。
基于 [budtmo/docker-android](https://github.com/budtmo/docker-android) `emulator_14.0`（v3.9.1-p3）。

> 本目录是 `linux_browser_service`（9300）repo 的一部分，但**运行时完全独立**：
> 独立 compose project `android-emu`、独立网络、端口避开 9222/9300，与 `cdp-manage` 互不影响。
> 2026-12-26 从 `/home/server/services/android-emu` 并入本 repo。

## 快速开始（按需启动，用完就关）

模拟器**不随主机开机自启**（`restart: "no"`）。它满载吃约 2.4 GiB 内存 + 2 核，
这台机器 14 GiB 总内存且已在用 swap —— **用完请务必 `down`**。

```bash
cd /home/server/linux_browser_service/services/android-emu
docker compose up -d      # 启动
docker compose down       # 停止（保留 AVD 数据，不会丢）
docker compose logs -f    # 看日志
```

启动约 35 秒到 `sys.boot_completed=1`（实测）。

## 端口（全部绑定 127.0.0.1）

| 主机端口 | 容器端口 | 用途 |
|---|---|---|
| `127.0.0.1:6080` | 6080 | **noVNC 网页界面** → http://127.0.0.1:6080 |
| `127.0.0.1:5575` | 5555 | **adb**（`adb connect 127.0.0.1:5575`） |
| `127.0.0.1:5574` | 5554 | emulator console |

选 5575/5574 而非默认 5555/5554 的原因：主机 5555 已被 `open-webui` 占用；
5900/5901 被主机 x11vnc 占用。9222/9300/3111/8110/80/5432/8080 均未触碰。

## 连接 adb

**主机 adb 已装**（`/usr/bin/adb`，1.0.41 / 34.0.5-debian，`sudo apt install -y adb`）。

```bash
# 主机直连（推荐，无需进容器）
adb connect 127.0.0.1:5575
adb -s 127.0.0.1:5575 shell
adb -s 127.0.0.1:5575 install app.apk
adb -s 127.0.0.1:5575 exec-out screencap -p > shot.png

# 容器内 adb（备用）
docker exec android-emu adb devices
```

**注意**：主机 `adb devices` 会同时列出 `127.0.0.1:5575` 和 `emulator-5574`
（同一台设备的两种寻址方式），**用 `-s 127.0.0.1:5575` 明确指定**。

**截图前先唤醒** —— 屏幕休眠时 `screencap` 出来是纯黑图（实测 12.5 KB 的全黑 PNG，
`mWakefulness=Awake` 但 framebuffer 未刷新）。先敲：

```bash
adb -s 127.0.0.1:5575 shell input keyevent KEYCODE_WAKEUP
adb -s 127.0.0.1:5575 shell wm dismiss-keyguard
sleep 3 && adb -s 127.0.0.1:5575 exec-out screencap -p > shot.png
```

调试 web app：Chrome 已内置（113.0.5672.136）。在模拟器里打开
`chrome://inspect/#devices`，或用 `adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`。

## 资源占用（实测，2026-12-26）

| 项 | 数值 |
|---|---|
| 镜像 `budtmo/docker-android:emulator_14.0` | 11.5 GB（docker 报告） |
| 数据卷 `android-emu-data` | 1.6 GB |
| 容器内存 | 约 2.4 GiB 启动后 / 上限 5 GiB（`mem_limit: 5g`） |
| 容器 swap 上限 | 6 GiB（`memswap_limit`） |
| CPU | 上限 2 核 |
| 客户机 RAM | **4096 MB**（`-memory 4096`，实测生效） |
| 客户机分辨率 | 1080×1920 |

**按需启动**：不随主机开机自启（`restart: "no"`）。用完 `docker compose down`，
数据卷 `android-emu-data` 保留，AVD 和已装 app 不会丢。

## 配置要点

- **`EMULATOR_DEVICE: "Nexus 5"` + `EMULATOR_ADDITIONAL_ARGS: "... -memory 4096"`** — 关键。
  - **Nexus 5 是唯一兼顾分辨率（1080×1920）与内存的 profile**。Samsung Galaxy S10
    profile 硬编码 `hw.ramSize=4096`，早期 `mem_limit=3g` 时 qemu 要 4 GiB 被 OOM 杀掉
    （dmesg 确认 `Memory cgroup out of memory: Killed process qemu-system-x86`）。
  - **`-memory 4096` 确实生效**（2026-12-26 实测推翻早前结论）：启动后
    `hardware-qemu.ini` 写成 `hw.ramSize = 4096`，客户机 `/proc/meminfo` 的
    `MemTotal` 从 2534552 kB 升到 **4016524 kB**。
    注意 `config.ini` 仍是 `hw.ramSize = 2048` —— **emulator 每次启动从设备档案重建
    `hardware-qemu.ini`，该文件优先级最高**，所以只看 `config.ini` 会误判。
  - 早前记的「`-memory` 无效」是**误判**：当时 `mem_limit=3g` 卡着，qemu 要 4 GiB
    直接被杀，看起来像参数没作用。**上限放开到 5g 后参数就生效了。**
  - 其它 profile 原始 RAM：Nexus 4=1907、Nexus 7=1024、Nexus One=512、Nexus S=343。
- **`USER_BEHAVIOR_ANALYTICS: "false"`** — 该项目默认会向 Google Forms + ipinfo.io
  外发使用数据（城市/地区/设备型号等）。已关闭。
- **IPv6 网络** — qemu 的 modem chardev 要连 `::1`，用 `AI_ADDRCONFIG` 解析。
  在没有 IPv6 的桥接网络上会失败（`address resolution failed for ::1:37425`）并立即退出。
  因此 `enable_ipv6: true` + 专用子网 `172.31.77.0/24` / `fd00:dead:beef:77::/64`。
  已实测验证：默认桥接 FAIL，加 IPv6 后 OK。
- **KVM** — `/dev/kvm` 必需，主机 GID `kvm=991`、`render=990`、`video=44`，
  用 `group_add` 显式传入（镜像内用户是 uid 1300 / gid 1301，不在这些组里）。
- **`EMULATOR_GPU: software`** — 未使用 GPU 加速。`EMULATOR_GPU=host` 会加 `-no-window`，
  导致 noVNC / screencap 全部黑屏。
- `restart: "no"` — **按需启动**，刻意不随主机开机自启（满载约 2.4 GiB 内存 + 2 核）。
  崩了也不会自己起来，需要手动 `docker compose up -d`。
- healthcheck 校验 `getprop sys.boot_completed == 1`。
  （早期版本用 `adb devices | grep emulator-5554` 会误判——设备列表标题行也能匹配上，
  qemu 已死也报 healthy。）

## 已知坑

1. **"System UI isn't responding" 弹窗** — 出现在客户机只有 2.5 GB RAM 的旧配置下。
   **客户机加到 4 GB（`-memory 4096`）后不再出现**（2026-12-26 实测，桌面干净无弹窗）。
   若仍出现：`adb -s 127.0.0.1:5575 shell su root 'kill $(pidof com.android.systemui)'`，
   约 25 秒后恢复。
2. **休眠时 `screencap` 出纯黑图** — 见「连接 adb」一节，截图前先 `KEYCODE_WAKEUP`。
3. **`--storage-opt size` 在本机不生效** — overlayfs 实测写入 20 MB 到 10 MB 限额仍成功。
   compose 里的磁盘上限因此只是注释说明，实际靠 `EMULATOR_DATA_PARTITION: 2048m` 控制。
4. **`docker system df` 会挂死** — 用 `docker images --format` 逐项统计。
5. **AVD 数据持久化** — 挂载了 `android-emu-data:/home/androidusr`。删掉该 volume 会重建 AVD。
6. 首次引导后 `disk.dataPartition.size` 会按 profile 生成（6 GB 稀疏），实际占用远小于此。

## 相关文件

- `docker-compose.yml` — 部署配置
- 数据卷 `android-emu-data`（与目录路径无关，移动目录不会丢）
- 备份：`/tmp/android-emu-compose.bak-20261226`（改内存上限前）、
  `/tmp/android-emu-README.bak-20261226`
- 截图样例：`/tmp/android-host-awake.png`（1080×1920，Android 14 桌面，4 GB 客户机）
