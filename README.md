# Axon

<p align="center"><img src="docs/axon-logo.png" alt="Axon logo" width="620"></p>

**面向 ARM 固件的桌面遥测变量配置工具。** 读取 `.axf` / ELF 的 DWARF 调试信息，按符号路径收藏变量，编排通道并生成小端二进制切换帧。当前为 **V1.4.0**，应用窗口、可执行文件和工作区统一使用 **Axon** 名称。

Python + pyelftools + pywebview + pyserial 后端配合本地 HTML/CSS/JavaScript 仪表盘；无需前端构建、CDN 或数据库。V1/V1.4 可生成、复制配置帧，可通过本机串口或 TCP Client 发送，旁路录制 JustFloat 遥测为 CSV；串口/TCP 下行原始字节同时由本机 `127.0.0.1:9000` 代理零延迟转发给 VOFA+。UDP 转发尚未接入。

## v1.4.0 新特性

- **JustFloat CSV 手动录制**：串口/TCP 旁路异步有界队列录制（UTF-8 BOM、每秒刷盘、`00 00 80 7F` 拆包/粘包与帧长校验），VOFA+ 代理不受影响；支持从当前监视通道勾选子集、顶部与卡片闪烁 `REC` 标志、先写临时缓存后选择 `.csv` 保存位置（取消保存弹窗自动放弃该轮记录、拒绝覆盖同名文件），并在断线/切链路/切工作区/固件变更/退出时自动收尾。
- **收藏夹分页**：Favorites 改为每页 7 项翻页展示，节省工作台纵向空间。

## v1.3.1 修复

- **Keil 压缩可写段独立全局变量解析**：当 Keil `armlink` 对 `RW_IRAM*` 启用 RW 压缩导致 `sh_size` 小于运行期 RAM 跨度时，按 `.symtab` 中对应可写段的 `STT_OBJECT` 符号扩展节区上界，完整恢复 `g_leg_fric_ff` 等独立全局变量/数组，并升级解析缓存版本（`v2_`）自动刷新。

## v1.3.0 新特性

- **嵌入式 C99 固件接入库生成器**：替代纯提示词接入，支持裸机（PRIMASK 零 CMSIS 依赖）、FreeRTOS（`taskENTER_CRITICAL`）与自定义 RTOS（独立 `axon_port_user.h` 重导出不覆盖），内置自主指定 RAM 白名单、流式超时分段重同步与私有协议库整帧直通入口 `axon_apply_frame()`，并附带「协议与易错点说明」页。
- **TCP 掉电自动重连与 VOFA+ 代理保活**：TCP 上游启用系统 TCP keepalive（5s/1s/3 次）并在首次失败或断线后按 `1s -> 2s -> 4s -> 5s...` 后台自动重连；连接即启动并全程保留本机代理与 VOFA+ 客户端不断开，恢复后不自动重发配置帧，`.axf` 变更或解析失败时锁定发送直至重新解析确认。
- **DWARF 解析 SHA-256 磁盘缓存**：按固件哈希缓存解析结果（保留最近 16 份），未改动的 `.axf` 启动与切换工作区实现毫秒级加载；修复同工作区切换 `.axf` 路径同步。
- **全套深浅双主题与品牌图标统一**：基于 Axon 蓝紫脉冲 Logo 重构深浅双主题界面与多尺寸 Windows 图标。

## v1.1.0 新特性

- **Axon 品牌与命名统一**：窗口、`Axon.exe`、`.axon` 工作区和本机代理文件命名统一；旧 `.tmws` 工作区继续只读兼容并写回原路径。
- **`.axf` 更新闭环**：后台轻量轮询 mtime/size，自动弹窗选择“已烧录，更新”或“忽略本次更新”；更新后重解析并重绑定收藏/槽位地址。
- **串口/TCP 共用 Local proxy**：串口或 TCP Client 作为唯一上游，`127.0.0.1:9000` 代理把下行原始字节转发给 VOFA+。
- **串口热插拔防护**：读线程捕获 `SerialException`/`OSError`，断线状态和错误回传连接页，可刷新端口重连。
- **受控写入预留**：工作区 Schema 新增可选 `writable_ram_ranges`，与只读 RAM 白名单分离，V1 不参与帧生成。
- **通用项目接入提示词**：固定协议/指纹契约，先勘察 MCU/RTOS/链路/RAM，从实际链接脚本推导白名单；无法确认时安全回退。

## 功能概览

| 模块 | 当前能力 |
| --- | --- |
| 固件解析 | 后台解析全局/静态变量，展开结构体、类、union 和定长多维数组 |
| 类型与地址 | 7 种协议基础类型及 1 字节 bool，完整宽度 RAM 白名单检查 |
| 变量浏览 | 变量树、路径/类型/地址搜索；仅展开相关分支，名称命中的结构体默认折叠 |
| 通道配置 | 收藏夹、命名预设、拖拽/按钮排序，重编译后按路径匹配最新地址 |
| 协议帧 | CRC-16/MODBUS、小端编码，HEX / C 数组 / Python Bytes 输出 |
| 固件更新 | 后台 mtime/size 监听、自动更新/忽略弹窗、烧录确认后重解析 |
| 串口连接 | 本机 COM 口连接/断开、配置帧发送与下行原始字节转发 |
| 串口/TCP + 本机代理 | 单条上游连接；本机代理把串口或 TCP 下行原始字节转发给 VOFA+ |
| JustFloat CSV 录制 | 旁路解码（`00 00 80 7F` 帧尾）与异步有界队列写盘，UTF-8 BOM 表头锁定符号路径，断线/固件更新自动收尾，不影响 VOFA+ |
| 多项目 | `.axon` 工作区（兼容读取旧 `.tmws`）、500ms 自动保存、启动恢复及最近 5 个工作区 |
| 桌面分发 | Windows x64 单文件 `Axon.exe`，无控制台，无需预装 Python |
| 示例模式 | 无固件文件即可体验 16 个示例符号与模拟发送日志 |
| 固件接入库 | 直接生成裸机 / FreeRTOS / 自定义 RTOS 的 C99 源码库（含用户指定 RAM 白名单与协议易错点说明） |

## 获取源码

```powershell
git clone https://github.com/ifr-ct/Axon.git
cd Axon
```

源代码仓库不包含 `dist/`、虚拟环境、构建缓存、个人 `.axon` / 旧 `.tmws` 或真实固件。已有本地 EXE 可直接使用；从 Git 克隆后请按下文运行源码或构建 EXE。

## 目录与核心模块

```text
main.py                       pywebview 窗口 / 回环 HTTP 服务
start.bat                     Windows 一键安装依赖并启动
telemetry/
  parser.py                   后台 ELF/DWARF 解析（含 SHA-256 磁盘缓存）+ 示例数据
  stream.py                   JustFloat 帧同步与小端 float32 解包器
  recorder.py                 异步有界队列 CSV 录制器（UTF-8 BOM，1s 刷盘）
  onboarding.py               项目接入提示词模板与当前协议快照
  sdk_generator.py            嵌入式 C99 固件接入库生成器（裸机 / FreeRTOS / ZIP & 目录导出）
  protocol.py                 ChannelSlot、CRC16、纯函数编解码
  bridge.py                   UI 动作、后台任务、刷新提示与路径重绑定
  storage.py                  app_state.json / .axon 校验与原子替换写入
  transports/
    base.py                   统一生命周期与接收回调接口
    mock_transport.py         V1 模拟发送、最多保留 200 条日志
    serial_transport.py       真实串口连接 / 发送 / 下行接收转发（pyserial）
    tcp_client_transport.py   单条 TCP Client 连接 / 发送 / 接收回调
    proxy_server.py           127.0.0.1 本机代理（转发下行字节给 VOFA+）
    __init__.py               TransportManager 调度
web/                          HTML、CSS、JavaScript 仪表盘
tests/                        unittest 与程序生成的 ARM ELF 测试数据
requirements.txt              Python 依赖
requirements-build.txt        PyInstaller 构建依赖
Axon.spec                     单文件 EXE 打包配置（包含 web 资源）
ROADMAP.md                    V1/V2 范围与技术栈决策
docs/axon-logo.png            README 品牌图
AGENTS.md                     贡献指南
```

## 启动

### Windows 单文件 EXE

直接双击 `dist/Axon.exe`，无需 BAT、Python 或虚拟环境。可将 EXE 单独复制到其他文件夹；HTML/CSS/JavaScript、Python 运行时与解析依赖已打包。

目标系统为 Windows x64，仍需系统安装 Microsoft Edge WebView2 Runtime 和 .NET Framework 4.6.2+（通常 Windows 10/11 已有）。工作区记忆仍保存在用户目录 `~/.axf_telemetry/`，不会写入临时解包目录。单文件首次启动会先解包，可能需要数秒。若启动失败，查看 `~/.axf_telemetry/startup.log`。

重新构建 EXE：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-build.txt
.\.venv\Scripts\python.exe -m PyInstaller --noconfirm Axon.spec
```

构建结果为 `dist/Axon.exe`，可单独复制到其他目录。开发环境已有 `.venv` 时可跳过第一条命令。打包不包含用户配置与工作区；在其他电脑使用时需同时复制自己的 `.axon`（旧 `.tmws` 仍可打开）和对应固件，保持相对目录关系。

### 从源码启动

推荐 Windows、Python 3.11+、Microsoft Edge WebView2 Runtime。首次启动需要联网安装 Python 依赖。

```powershell
.\start.bat
```

或手动安装、运行：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe main.py
```

浏览器开发模式（首次安装最小依赖后运行）：

```powershell
.\.venv\Scripts\python.exe -m pip install pyelftools pyserial
.\.venv\Scripts\python.exe main.py --browser
```

该模式会打开默认浏览器并在终端打印随机分配的回环端口；可选 `--port <port>` 固定端口。原生文件选择和拖入文件路径功能使用桌面模式；浏览器模式请输入本地绝对路径。

服务仅监听 `127.0.0.1`，每次启动生成 API 令牌；关闭桌面窗口或在浏览器服务终端按 Ctrl+C 退出。若桌面运行失败，先使用浏览器模式检查界面，再检查 WebView2 与 .NET 安装情况。

## 使用

1. 点击“加载示例符号”体验 16 个变量（含 bool）；默认预选 4 通道。或浏览/粘贴本地 `.axf` 路径并点击箭头。桌面 WebView2 支持将文件拖入路径框；普通浏览器请粘贴绝对路径。
2. 展开变量树，点击 ☆ 收藏，点击 + 添加通道。搜索支持路径、类型和十六进制地址。大固件界面最多展示匹配结果的前 500 个叶子，请搜索缩小范围。
3. 拖动槽位或使用 ↑/↓ 调序。HEX 按字段着色，可切换 C-Array / Python Bytes，或用黑色快捷按钮复制。
4. 保存通道预设。收藏与预设仅保存符号路径，加载新版固件后自动解析最新地址；失配显示 Missing，阻止生成错误帧。
5. 设置页可调整帧头、最大通道数与 RAM 白名单。所有 RAM 区间采用 `[start, end)`；检查变量完整宽度。越界符号标黄且不能从变量树添加。
6. 后台线程每秒检查当前 `.axf` 的修改时间与大小，稳定变化后自动弹出更新提示。选择“已烧录，更新”会重新解析并重绑定收藏/槽位地址；选择“忽略本次更新”后，只有检测到新的文件变化才会再次提示。若点击更新时 Keil 仍在生成文件、文件被占用或尚未落盘，会显示错误并重新等待下一次文件变化，不会卡住监听。解析在工作线程进行，失败保留上一次有效符号。新固件仍保留原通道路径。
7. 连接页可连接本机串口，或用 TCP Client 连接车上模块；串口/TCP 连接成功后 Local proxy 默认在 `127.0.0.1:9000` 等待 VOFA+。Mock 仅写日志；串口/TCP 写入成功只代表字节离开主机，不代表固件已接收或生效。

### JustFloat CSV 手动录制

连接串口或 TCP 上游、加载固件并选择有效通道后，可在工作台右侧「CSV 记录」卡片手动录制 JustFloat 下行遥测：

1. 直接在卡片内从当前监视通道勾选需要保存的列（不和全量监视槽位强绑定），点击「开始录制」立即启动录制，并在卡片与顶部状态栏显示闪烁的 `REC` 标志。
2. 录制采用「先缓存后选址」机制：实时帧先写入本地临时缓存文件并每秒刷新缓冲；停止录制后可通过系统保存对话框（桌面模式）或本机路径弹窗（浏览器模式）选择 `.csv` 保存位置，在弹窗中点击取消将自动放弃本次记录并清理临时文件。已存在的同名文件会被拒绝，不会覆盖。
3. 录制期间锁定列名并**暂停下发新的槽位配置帧**；接收线程仅做零阻塞入队，后台工作线程仍按当前监视通道总长度与 `00 00 80 7F` 帧尾严格解帧并按勾选子集写入 CSV，串口/TCP 原始字节继续零延迟直通 VOFA+ 代理。
4. CSV 采用 UTF-8 BOM + 逗号分隔，表头固定为 `timestamp_utc,elapsed_ms,<勾选符号路径…>`，时间戳取主机收到帧尾字节块的时刻。
5. 手动停止、设备断线（由传输层直接通知记录器，即使 TCP 快速重连也不会把设备重启后的默认通道写进旧 CSV）、`.axf` 更新、帧长/帧尾校验异常、队列溢出、写盘失败、切换链路/工作区或退出 Axon 时自动写完已收到的完整帧并关闭临时文件。条件触发录波留待下一阶段。

### 串口连接与转发

在连接页输入或选择 COM 口，设置波特率和数据位后点击“连接串口”。连接成功后帧区按钮变为“串口发送”，按当前配置帧写入串口；同时 Local proxy 默认启动，串口收到的下行原始字节会转发给 VOFA+。写入/读取失败会关闭端口并显示错误，需重新连接。点击“切换到模拟发送”可在无硬件时继续使用 Mock。串口配置随工作区保存在 `.axon` 的 `transport.serial`，启动或切换工作区时不会自动打开端口。

串口下行只按原始字节转发，不解析协议，也不提供 ACK、自动重连或流控配置；TXD/RXD 接线、电平、波特率和数据位仍需与固件一致。

### 串口/TCP 上游与本机代理

串口或 TCP Client 连接车上模块，只建立一条上游连接。点击「连接 TCP」时即启动 Local proxy（默认监听 `127.0.0.1:9000`），即使模块仍在启动；VOFA+ 连接该地址即可查看波形，也可在代理卡片中单独启动、停止或修改监听端口。代理只把上游收到的原始下行字节广播给本机 VOFA+ 客户端，不解析、不回传、不缓存。

TCP 上游启用系统 TCP keepalive（优先 5 秒空闲后每秒探测、最多 3 次；不可用参数沿用系统值），不向模块发送应用层心跳。模块因刷机断电、首次未就绪或远端断开后，Axon 保持本地代理与已有 VOFA+ 客户端不断开，并按 `1s -> 2s -> 4s -> 5s...` 间隔（单次连接超时 3 秒）后台自动重连；恢复后继续转发实时数据且**不会自动重发配置帧**（需确认固件更新并重新解析后手动发送）。主动断开 TCP、切换工作区/传输方式或关闭 Axon 时取消重连并停止代理。

串口配置保存在 `.axon` 的 `transport.serial`，TCP 配置保存在 `transport.tcp`，代理配置保存在 `transport.proxy`；启动或切换工作区不会自动连接、监听。当前没有串口自动重连、应用层心跳、TLS 或 UDP 转发；串口连接失败、TCP 重连状态或代理端口被占用会在连接页显示。

## 多项目工作区与启动记忆

右上角工作区切换器显示当前名称与保存状态：绿色为已保存，琥珀色为等待保存，红色为写入失败。菜单提供最近 5 个工作区、新建、打开 `.axon`、另存为、立即保存及在资源管理器中定位。桌面模式使用原生文件对话框；浏览器模式通过弹窗输入本地文件路径。

- 全局文件为 `~/.axf_telemetry/app_state.json`，只记录 `last_workspace`、最多 5 条去重的 `recent_workspaces` 路径和 `window_size: {width, height}`。
- 默认项目文件为 `~/.axf_telemetry/default.axon`；启动时若不存在会尝试读取旧版 `default.tmws`。首次启动进入内置空工作区，修改后自动创建默认文件。启动时恢复上次项目并后台解析其固件；工作区文件不存在时回退默认项目。损坏文件保留原样，并进入可“另存为”的内存工作区。
- 项目修改在最后一次操作后 **500ms** 自动保存；槽位顺序、收藏、预设、协议参数及固件选择都纳入持久化。切换项目和关闭窗口前立即刷新未保存修改。原文件只读时可通过“另存为”恢复保存。
- `.axon` 为标准 UTF-8 JSON，使用同目录临时文件、`fsync` 与 `os.replace` 原子替换。旧版 `.tmws` 可继续打开，保存时默认写回原路径；新建/另存为使用 `.axon`。固件路径优先相对于工作区目录保存，Windows 跨盘符时使用绝对路径；另存为会重新计算相对路径。
- 固件缺失或解析失败时，项目的收藏与当前槽位仍保留，界面提示 Missing。异步解析旧项目的结果不会覆盖新项目。示例模式的符号只存在于内存，重新启动后可再次点击“加载示例符号”。
- 旧版全局设置目录保留原样；如有旧收藏，可将其符号路径复制至新 `.axon` 的相应字段。

示例项目文件（RAM 区间采用半开区间，收藏与槽位仅存路径）：

```json
{
  "schema_version": 1,
  "name": "WheelLeg 调试",
  "axf_path": "build/WheelLeg.axf",
  "mcu_ram_ranges": [[536870912, 537001984], [603979776, 604504064], [805306368, 805601280]],
  "writable_ram_ranges": [],
  "protocol": {"header": "AA55", "max_channels": 12, "crc": "CRC-16/MODBUS"},
  "favorites": ["g_imu.pitch_rad"],
  "presets": {"姿态": ["g_imu.pitch_rad", "g_system.armed"]},
  "active_slots": ["g_imu.pitch_rad", "g_system.armed"],
  "transport": {}
}
```

`writable_ram_ranges` 是为 V2 受控在线写入预留的可选字段，默认空；它与只读 `mcu_ram_ranges` 物理分离，当前不参与帧生成或发送。

## 固件接入库与协议说明

点击顶部“固件接入库”打开两页式集成工作台：

1. **01 / 固件接入库生成器**：
   - **运行环境适配**：选择 **裸机（PRIMASK 保存/恢复，零 CMSIS 依赖）**、**FreeRTOS（`taskENTER_CRITICAL`）** 或 **自定义临界区宏**，零动态分配（无 `malloc`）、零外设/HAL 依赖，兼容 Keil AC5/AC6、ARM-GCC、IAR 及 C++。自定义模式生成独立 `axon_port_user.h`（未填锁宏时编译期 `#error` 阻断；重导出到同一目录时自动保留不覆盖）。
   - **自主指定 MCU RAM 白名单**：默认载入当前工作区区间，支持自由增删与备注名称；需对照芯片参考手册和实际链接脚本（`.sct` / `.ld` / `.map`）核对起止地址，勾选后可同步回写工作区白名单。
   - **导出接入文件**：`axon_config.h`、`axon_telemetry.h`、`axon_telemetry.c`、`axon_build_stamp.c`（支持 `-DAXON_BUILD_STAMP` / `-DAXON_BUILD_STAMP_HEADER` 覆写；Keil 勾选 *Always Build*，CMake 用 sentinel `OUTPUT` 生成 `axon_build_stamp_gen.c` 加入 `target_sources()`，兼容 Ninja/Make/VS，切勿使用 `PRE_BUILD` 或 `OBJECT_DEPENDS`）、`README_AXON.md`（自定义模式另含 `axon_port_user.h`），支持单文件复制、直接导出到工程目录或下载 ZIP。
   - **私有串口协议库适配**：除 `axon_rx_push_at` / `axon_rx_push` + `axon_poll` 流式接收（按接收时间判断超时并滑动重同步）外，库内提供整帧直通入口 `axon_apply_frame()`（复用工程自有拆包器，**必须在任务/主循环上下文调用，严禁在 ISR 中调用**）与 `axon_sample_floats()` / `axon_snapshot_slots()`（独立浮点数组输出，可直接传入私有发送库并规避 Plotter 指针去重）。
2. **02 / 协议与易错点说明**：
   - 实时汇总当前工作区的帧头/通道上限、CRC16 测试向量、RAM 半开区间与溢出保护、增量构建指纹刷新（Keil/CMake/Make/IAR）、ISR/任务上下文边界及私有协议库集成示例。

## 线协议

`Header[2] | Cmd=01[1] | Fingerprint LE[4] | N[1] | (Address LE[4], Type[1]) × N | CRC16 LE[2]`

总长 **10 + 5 × N** 字节（4 通道为 30 B）。CRC-16/MODBUS 初值 `0xFFFF`，反射多项式 `0xA001`，覆盖 CRC 之前的所有字节。类型编号依次为 float32、int32、uint32、int16、uint16、int8、uint8（0–6）。**1 字节 bool 显示为 bool，在线协议中复用 uint8（type 6），无需新增下位机枚举。** 不允许空帧、超限通道或越界地址。`decode()` 验证长度、命令、CRC 和槽位。

## 解析边界

支持已链接、32 位、小端 ARM ELF 可执行文件；需要 DWARF 调试信息。扫描具有静态绝对地址 `DW_OP_addr`、位于已分配可写段（包含自定义 RAM 段）的变量，展开结构体、类、union、定长多维数组与 typedef/const/volatile 包装。同名局部静态变量通过作用域、重复编译单元前缀区分；路径随编译单元名变更时需重新绑定。

V1 支持常量成员偏移和单个 `DW_OP_plus_uconst` 偏移表达式，支持 `DW_ATE_boolean` 编码的 1 字节 bool（包括 typedef/const 包装）；指针、bitfield、动态数组、double、动态位置/location list、C++ 虚继承等不支持的叶子会跳过或提示。递归限制 32 层、100000 个叶子。优化可能删除或改变调试变量；推荐保留调试符号并降低优化。固定地址 ROM 符号不作为可发送变量。

指纹仅对符号表中的 `g_telemetry_build_stamp` 字符串计算 CRC32，遇到结尾 NUL 即停止（与固件 `strlen` 一致），不再对整个 AXF 文件计算 CRC32。该符号应位于已初始化、可读取的段中，并确保目标端采用相同的构建标识字节。

## 验证

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
node --check web/app.js
```

测试包含 CRC 标准向量、字段字节序、非法帧、RAM 边界、收藏重绑定、预设、Mock/串口/TCP 发送、`.axf` 后台侦测与烧录确认重解析，以及串口/TCP 回环代理转发和无需交叉编译器生成的 ARM ELF32/DWARF4 集成夹具。串口测试通过伪造 `serial.Serial` 验证连接、写入、接收、断开和错误路径，不访问真实 COM 口；TCP/代理测试使用临时回环端口。真实 Keil/ARM Compiler 生成物仍需用目标工程验收，尤其是优化后的 C++ 类型和 DWARF 表达式。

当前测试覆盖协议、工作区、ARM ELF 夹具、串口传输、TCP 上游与串口/TCP 本机代理，以及接入提示词的自定义协议、Demo/过期帧排除和项目快照开关。Windows 11 x64 / Python 3.14.3 已完成单文件 EXE 窗口启动与 ARM ELF 夹具解析验证。Node.js 仅用于 JavaScript 语法检查，运行桌面程序无需安装 Node.js。

## 常见问题

- **未发现变量**：确认输入为已链接的 ARM ELF32 小端可执行文件，并保留 DWARF 调试信息。优化删除、动态位置与不支持的类型会影响可用变量，详细边界见上文。
- **收藏显示 Missing**：收藏按路径绑定；固件改名、成员删除或编译单元路径变更后，需重新选择变量。
- **帧无法生成**：至少选择 1 个通道，且槽位数量、类型和完整地址范围必须符合当前项目设置。Missing 和 RAM 越界都会阻止生成。
- **工作区保存失败**：查看切换器中的错误信息，检查目录写权限；可通过“另存为”保存到其他位置。
- **串口连接/发送/转发失败**：确认 COM 口未被其他程序占用、波特率和数据位匹配固件；发送或接收失败会自动关闭端口并显示错误，需重新连接，可用“刷新端口”重新枚举。串口下行原始字节会转发给本机代理；写入成功不等于固件已接收或生效。
- **TCP 连接/代理失败**：确认车上模块已监听目标 host:port；代理端口被占用、上游断开或 VOFA+ 未连接都会显示在连接页。代理只转发已收到的串口/TCP 下行字节，不回传、不缓存。
- **EXE 启动失败**：确认系统具备 WebView2 Runtime 和 .NET Framework，查看 `~/.axf_telemetry/startup.log`。无需复制 `.venv` 或 `web/` 到 EXE 旁边。

## 后续扩展与贡献

`BaseTransport` 与 `TransportManager` 已接入真实串口与单条 TCP Client；本机代理把串口或 TCP 下行原始字节转发给 VOFA+。UDP 转发仍为后续方向；V1 不解析遥测上行格式，串口/TCP 写入成功不代表固件已接收或生效。

V1 命名/安全边界/串口热插拔进度，以及 V2 P1–P4 规划和技术栈取舍见 [ROADMAP.md](ROADMAP.md)。

贡献前请阅读 [AGENTS.md](AGENTS.md)，修改核心逻辑后运行测试。反馈解析问题时，请说明芯片、编译器、优化等级和 DWARF 版本，并提供可公开的最小复现；请勿提交私有固件、个人工作区或凭据。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。第三方依赖遵循其各自许可证。
