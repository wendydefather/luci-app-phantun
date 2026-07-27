# luci-app-phantun

OpenWrt LuCI 插件，为 [Phantun](https://github.com/dndx/phantun)（UDP-over-TCP 隧道）提供图形化配置界面与多实例进程管理。

---

## 组件说明

| 包名 | 描述 |
|---|---|
| `phantun` | 核心包：预编译二进制 + procd init 脚本 + 默认配置 |
| `luci-app-phantun` | LuCI 前端：图形化配置界面（Lua CBI） |

---

## 安装

### 方法一：通过 OpenWrt SDK 构建

```sh
# 将本仓库克隆到 OpenWrt SDK 的 package 目录
git clone https://github.com/yourname/luci-app-phantun package/luci-app-phantun

# 更新 feeds 并构建
./scripts/feeds update -a
./scripts/feeds install -a

make package/phantun/compile V=s
make package/luci-app-phantun/compile V=s
```

### 方法二：直接安装预构建 .ipk

```sh
opkg install phantun_0.8.1-1_*.ipk
opkg install luci-app-phantun_1.0.0-1_all.ipk
```

---

## 快速配置（UCI 命令行）

```sh
# 添加一个服务端实例
uci set phantun.srv0=server
uci set phantun.srv0.enabled=1
uci set phantun.srv0.local_port=4567
uci set phantun.srv0.remote_addr=0.0.0.0:4568
uci set phantun.srv0.tun_name=phan-srv0
uci set phantun.srv0.tun_local=192.168.201.1
uci set phantun.srv0.tun_peer=192.168.201.2
uci commit phantun

# 添加一个客户端实例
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
| `local_port` | integer | ✓ | 本地监听端口（全局唯一） |
| `remote_addr` | string | ✓ | 远端地址，格式 `IP:Port` |
| `tun_name` | string | ✓ | TUN 网卡名，必须以 `phan-` 开头（全局唯一，≤15字符） |
| `tun_local` | IPv4 | ✓ | TUN 本端 IP（全局不重叠） |
| `tun_peer` | IPv4 | ✓ | TUN 对端 IP（全局不重叠） |
| `threads` | integer | ✗ | 工作线程数，留空自动 |

---

## 支持的目标架构

| OpenWrt ARCH | 对应 Rust 目标三元组 |
|---|---|
| `x86_64` | `x86_64-unknown-linux-musl` |
| `aarch64` | `aarch64-unknown-linux-musl` |
| `arm` | `armv7-unknown-linux-musl` |
| `mipsel` | `mipsel-unknown-linux-musl` |
| `mips` | `mips-unknown-linux-musl` |

---

## 防火墙说明

插件在服务启动时自动调用 `/etc/phantun/firewall.sh insert`，为所有 `phan-*` 前缀的 TUN 网卡注入放行规则：

- **OpenWrt 22.03+ (fw4/nftables)**：写入 `/etc/nftables.d/99-phantun.nft` 并触发 `fw4 reload`
- **OpenWrt 21.02 及以前 (iptables)**：直接向 FORWARD/INPUT 链插入规则

服务停止时自动清理以上规则。

---

## 日志查看

```sh
logread | grep phantun
```

---

## 已知限制

- 仅支持 IPv4（不支持 IPv6 远端地址）
- TUN 网卡名长度不能超过 15 字符（Linux 内核硬限制）
- 架构映射目前覆盖 x86_64 / aarch64 / arm / mipsel / mips，其他架构需手动扩展 Makefile
