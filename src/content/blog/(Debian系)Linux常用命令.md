---
"title": "Linux常用命令"
"slug": "(Debian系)Linux常用命令"
"pubDate": "2024-07-04T22:38:00+08:00"
"updatedDate": "2026-12-10T20:16:53+08:00"
"categories":
  - "计算机"
"tags": []
---

## 参考内容

- [解决ubuntu terminal 文件夹绿色高亮问题 - 三七鸽 - 博客园 (cnblogs.com)](https://www.cnblogs.com/linux-37ge/p/12944438.html)

## 文件 / 文件夹管理

```bash
cd -                                           # 回到上一次所在的目录
find 路径 -name '模式'                         # 查找匹配名称的文件和目录
find . -mindepth 1 -maxdepth 1 -type f | wc -l # 统计当前目录中的普通文件数
find . -mindepth 1 -maxdepth 1 -type d | wc -l # 统计当前目录中的子目录数
lsof 文件路径                                  # 查看某个文件被哪些进程读写
```

查找当前目录下最近修改过的文件（例如 2 到 8 小时内，或最近 30 天内移动备份）：

```bash
find . -type f -mmin +120 -mmin -480           # 列出 2 到 8 小时内修改过的文件
# 先确认列表无误，再批量移动（-n 避免同名覆盖）
find . -type f -mtime -30 -exec mv -n -t ../back {} +
```

### Ubuntu Terminal 文件夹是绿色高亮

一般是因为该目录对其他用户可写（`o+w`）且没有设置 sticky bit（`+t`，如 `/tmp` 带有 `t` 就不会显示绿底）。终端把它当作高风险目录，所以用绿色背景高亮提示。

解决办法：

```bash
chmod o-w 文件夹
```

> 注：如果是在 WSL 里访问挂载的 Windows 目录，未开启 `metadata` 时目录默认显示 `777` 权限，`chmod o-w` 不会生效，需要在 `/etc/wsl.conf` 中启用 `metadata`。

## 系统管理

```bash
uname -a                 # 查看系统内核与架构
cat /etc/os-release      # 查看发行版及版本信息
lscpu                    # 查看 CPU 信息
lsmod                    # 查看内核已加载的模块
lspci                    # 查看 PCI 设备
lsusb                    # 查看 USB 设备
lsblk -f                 # 查看磁盘、分区、文件系统与挂载点
df -hT                   # 查看磁盘剩余空间及文件系统类型
free -h                  # 查看内存与 Swap 使用情况
sudo ethtool <网卡名>    # 查看指定网卡状态（如 enp3s0、eth0）
```

用户与组管理：

```bash
sudo groupadd 组名                 # 创建一个新的用户组
sudo adduser 用户名                # 交互式创建普通用户（含家目录与默认 shell）
sudo passwd 用户名                 # 修改用户密码
sudo passwd -S 用户名              # 查询账号密码状态
sudo userdel -r 用户名             # 删除用户及其家目录
```

系统服务与进程（systemd）：

```bash
sudo systemctl status 服务名               # 查看服务状态
sudo systemctl start|stop|restart 服务名
sudo systemctl enable|disable --now 服务名 # 开机自启 / 取消自启并立即生效

ps aux                                     # 查看运行中的进程
pgrep -a 关键词                            # 按名称查找进程 PID 与命令行
kill PID                                   # 正常终止进程（SIGTERM）
kill -9 PID                                # 强制杀死无响应进程（SIGKILL）
pkill 进程名                               # 按进程名终止进程

sudo reboot                                # 重启系统
sudo poweroff                              # 关闭系统并断电
```

## 打包 / 解压

现代 GNU `tar` 解压时会自动识别 gzip / bzip2 / xz / zstd 等格式，不用单独记 `-z` / `-j`：

```bash
tar -caf archive.tar.gz 目录       # 按后缀自动选择压缩格式打包（也可用 .tar.zst）
tar -xf archive.tar.gz             # 自动识别格式并解压（需要看进度可加 -v）
```

## 包管理命令

日常交互统一使用 `apt`（脚本里才需要保留稳定的底层 `apt-get` / `apt-cache`）：

```bash
apt search 关键词                  # 搜索包
apt show 包名                      # 查看包信息（版本、大小、说明）
apt depends 包名                   # 查看包依赖
apt rdepends 包名                  # 查看哪些包依赖该包

sudo apt update                    # 更新软件源索引
sudo apt upgrade                   # 升级已安装的包
sudo apt full-upgrade              # 处理依赖变更的完整升级（替代 dist-upgrade）
sudo apt install 包名              # 安装包
sudo apt reinstall 包名            # 重新安装包
sudo apt --fix-broken install      # 修复破损的依赖关系
sudo apt remove 包名               # 卸载包（保留配置文件）
sudo apt purge 包名                # 彻底卸载包（连同配置文件）
sudo apt autoremove --purge        # 清理不再需要的依赖包及配置
sudo apt clean                     # 清理 /var/cache/apt/archives 中的安装包缓存
apt source 包名                    # 下载源码包（需开启 deb-src 源）
```

`dpkg` 与文件归属查询：

```bash
dpkg -L 包名                       # 查看包安装了哪些文件
dpkg -S 文件路径                   # 查找已安装文件属于哪个包
apt-file search 文件名             # 在软件源中查找文件属于哪个包（需先装 apt-file 并 update）
sudo apt purge '~c'                # 清除已卸载包的残余配置文件
```

软件列表备份与迁移（保留「手动安装」标记，不影响后续 `autoremove`）：

```bash
apt-mark showmanual > pkglist.txt
xargs -a pkglist.txt sudo apt install
```

## 网络

```bash
ip -br addr                        # 简洁查看各网卡与 IP 地址
ip link                            # 查看网卡链路状态与 MAC 地址
ip route                           # 查看路由表
ip neigh                           # 查看局域网 ARP / 邻居表（IP 与 MAC 对应）
curl -s https://ifconfig.me        # 查看当前公网出口 IP
sudo ss -tlnp                      # 查看本机监听中的 TCP 端口与进程（可加 'sport = :80' 过滤）
ss -nt state established           # 查看当前 ESTABLISHED 状态 TCP 连接
```

## 日期和时间

```bash
timedatectl status                 # 查看系统时间、时区与 NTP 同步状态
sudo timedatectl set-ntp true      # 开启自动网络校时
```

## 数据库

### 从 MySQL 中导出和导入数据

```bash
mysqldump 数据库名 > 备份.sql      # 导出数据库
mysql 数据库名 < 备份.sql          # 导入数据库
```
