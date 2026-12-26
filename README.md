# luci-app-phantun

OpenWrt LuCI 插件，为 [Phantun](https://github.com/dndx/phantun)（UDP-over-TCP 隧道）提供图形化配置界面与多实例进程管理。

---

## 组件说明

| 包名 | 描述 |
|---|---|
| `phantun` | 核心包：预编译二进制 + procd init 脚本 + 防火墙助手 + 默认配置 |
| `luci-app-phantun` | LuCI 前端：图形化配置界面（Lua CBI，已声明 `+luci-compat` 兼容 OpenWrt 23.05+） |

---

## 安装

### 方法一：通过 OpenWrt SDK 构建

```sh
# 将本仓库克隆到 OpenWrt SDK 的 package 目录
git clone https://github.com/wendydefather/luci-app-phantun.git

# 更新 feeds 并构建
./scripts/feeds update -a
./scripts/feeds install -a

make package/phantun/compile V=s
make package/luci-app-phantun/compile V=s
```

### 方法二：直接安装预构建 .ipk

```sh
opkg install phantun_0.8.1-2_*.ipk
opkg install luci-app-phantun_1.0.0-1_all.ipk
```

---

## 快速配置（UCI 命令行）

```sh
# 添加一个服务端实例（将伪装后的流量还原并转发给本机 127.0.0.1:4568）
uci set phantun.srv0=server
uci set phantun.srv0.enabled=1
uci set phantun.srv0.local_port=4567
uci set phantun.srv0.remote_addr=127.0.0.1:4568
uci set phantun.srv0.tun_name=phan-srv0
uci set phantun.srv0.tun_local=192.168.201.1
uci set phantun.srv0.tun_peer=192.168.201.2
uci commit phantun

# 添加一个客户端实例（local_port 填纯端口时默认监听 127.0.0.1:4568；如需局域网访问可填 0.0.0.0:4568）
uci set phantun.cli0=client
uci set phantun.cli0.enabled=1
uci set phantun.cli0.local_port=4568
uci set phantun.cli0.remote_addr=203.0.113.1:4567
uci set phantun.cli0.tun_name=phan-cli0
uci set phantun.cli0.tun_local=192.168.202.1
uci set phantun.cli0.tun_peer=192.168.202.2
uci commit phantun

# 启动服务
/etc/init.d/phantun enable
/etc/init.d/phantun start
```

---

## UCI 字段参考

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `enabled` | boolean | ✓ | 实例开关（0/1） |
| `local_port` | integer / string | ✓ | 服务端：本地监听端口（`1-65535`）；客户端：纯端口（默认绑定 `127.0.0.1:Port`）或 `IPv4:Port`（如 `0.0.0.0:4568`）。端口号全局唯一 |
| `remote_addr` | string | ✓ | 远端地址，格式 `IPv4:Port`（例如服务端转发本机 `127.0.0.1:4568`，客户端连远端 `203.0.113.1:4567`） |
| `tun_name` | string | ✓ | TUN 网卡名，必须以 `phan-` 开头，仅允许字母/数字/`-`/`_`（全局唯一，≤15字符） |
| `tun_local` | IPv4 | ✓ | TUN 本端 IP（全局不重叠，且不能与同实例 `tun_peer` 相同） |
| `tun_peer` | IPv4 | ✓ | TUN 对端 IP（全局不重叠，且不能与同实例 `tun_local` 相同） |
| `threads` | integer | ✗ | 工作线程数（正整数 `>= 1`），留空自动使用全部 CPU 核心 |

---

## 支持的目标架构

| OpenWrt ARCH | 对应上游预编译资产 | 说明 |
|---|---|---|
| `x86_64` | `phantun_x86_64-unknown-linux-musl.zip` | 含 SHA256 校验 |
| `aarch64` | `phantun_aarch64-unknown-linux-musl.zip` | 含 SHA256 校验 |
| `i386` | `phantun_i686-unknown-linux-musl.zip` | 含 SHA256 校验 |
| `arm`（ARMv7） | `phantun_armv7-unknown-linux-musleabihf.zip` | 仅硬浮点（hard-float）；软浮点 ARM 需源码编译 |
| `arm`（其他） | `phantun_arm-unknown-linux-musleabihf.zip` | 仅硬浮点（hard-float）；软浮点 ARM 需源码编译 |
| `mipsel` | `phantun_mipsel-unknown-linux-musl_nightly.zip` | 上游 nightly 构建；无 FPU 路由器可能需源码编译 |
| `mips` | `phantun_mips-unknown-linux-musl_nightly.zip` | 上游 nightly 构建；无 FPU 路由器可能需源码编译 |
| `mips64` | `phantun_mips64-unknown-linux-muslabi64_nightly.zip` | 上游 nightly 构建 |

---

## 防火墙与 NAT 说明

### 自动放行规则（`firewall.sh`）

插件在至少有一个启用实例时会自动调用 `/etc/phantun/firewall.sh insert`，为所有 `phan-*` 前缀的 TUN 网卡放行 INPUT / OUTPUT / FORWARD 流量：

- **OpenWrt 22.03+ (fw4 / nftables)**：在 `/etc/config/firewall` 中维护命名 zone `firewall.phantun`（`input/output/forward = ACCEPT`），通过 `list device 'phan-*'` 直接匹配内核 TUN 网卡并重启防火墙（不写入 `/etc/nftables.d/`，避免破坏 fw4 表结构）。
- **OpenWrt 21.02 及以前 (iptables)**：直接向 `FORWARD`/`INPUT`/`OUTPUT` 链插入带 `--comment phantun` 标记的放行规则（使用 `iptables -w` 避免 xtables 锁冲突）。

服务停止或禁用全部实例时，会自动调用 `/etc/phantun/firewall.sh flush` 清理以上规则。

### NAT 转发规则（DNAT / MASQUERADE，按需手动配置）

> **注意**：`firewall.sh` **仅负责放行** `phan-*` TUN 网卡流量，**不会自动添加 NAT/MASQUERADE/DNAT 规则**。按照 Phantun 工作原理，请根据部署角色在 `/etc/config/firewall` 中补充对应 NAT 规则：

- **客户端（Client）**：通常需要在出站 WAN zone 开启 `masq '1'`（OpenWrt 默认 WAN zone 已开启 MASQUERADE），确保来自 `tun_peer`（如 `192.168.202.2`）的伪装 TCP 包能正确做源地址转换发出。
- **服务端（Server）**：需要将外部到达 WAN 口对应 TCP 端口（如 `4567`）的流量 DNAT 到该实例的 `tun_peer`（如 `192.168.201.2:4567`）。UCI 示例：
  ```sh
  uci add firewall redirect
  uci set firewall.@redirect[-1].name='phantun-srv0-dnat'
  uci set firewall.@redirect[-1].src='wan'
  uci set firewall.@redirect[-1].proto='tcp'
  uci set firewall.@redirect[-1].src_dport='4567'
  uci set firewall.@redirect[-1].dest='phantun'
  uci set firewall.@redirect[-1].dest_ip='192.168.201.2'
  uci set firewall.@redirect[-1].dest_port='4567'
  uci set firewall.@redirect[-1].target='DNAT'
  uci commit firewall
  /etc/init.d/firewall reload
  ```

---

## 日志查看

```sh
logread | grep phantun
```

---

## 已知限制

- 仅支持 IPv4（不支持 IPv6 远端地址）
- TUN 网卡名长度不能超过 15 字符（Linux 内核硬限制），且仅允许字母、数字、`-` 和 `_`
- ARM 预编译二进制为硬浮点（`musleabihf`），MIPS 预编译为上游 nightly 构建；软浮点或未列入架构需自行从源码编译
