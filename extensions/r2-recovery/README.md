# R2 文件记录恢复扩展

这是一个为 Cloudflare Pages 适配的独立扩展，用于扫描原版 ImgBed 绑定的 R2 Bucket，并将缺失的文件记录补录到原版 D1 的 `files` 表。

扩展主体位于 `extensions/r2-recovery/`；Pages 路由包装位于 `functions/__r2-recovery/`。除新增文件外，不修改原版已有文件。

## 特性

- 以 Pages Functions 路由方式运行，不需要另外创建 Worker。
- 复用原版 `authenticate()` 管理员认证逻辑，要求 `manage` 权限。
- 只扫描 R2 对象元信息，不下载文件内容。
- 分页扫描，逐批查询 D1。
- 使用 `INSERT OR IGNORE`，不会覆盖已有 D1 记录。
- 恢复前再次执行 R2 `head()`，确认对象仍然存在。
- 不修改、不删除、不重新上传 R2 对象。
- 不自动重建图库索引；恢复后由管理员在原版后台手动执行「重新索引」。

## Pages 部署前提

1. Pages 项目使用本仓库的 M 支线，并通过 Git 集成部署。
2. Pages 项目已启用 Functions；本仓库原本就有根目录 `functions/`。
3. Pages 项目绑定原版正在使用的 D1 和 R2 资源。
4. 原版管理员认证已启用。

## Pages 绑定配置

在 Cloudflare Dashboard 打开对应 Pages 项目，进入 **Settings → Bindings**，确认生产环境绑定如下：

| 类型 | Variable name | 资源 |
| --- | --- | --- |
| D1 database | `img_d1` | 原版 ImgBed 正在使用的 D1 数据库 |
| R2 bucket | `img_r2` | 原版 ImgBed 正在使用的 R2 Bucket |

如果还需要在 Preview 环境测试，也要单独配置 Preview 对应的绑定。不要创建新的数据库或 Bucket 来代替原版资源。

绑定名称必须严格为 `img_d1` 和 `img_r2`，因为恢复扩展直接使用这两个环境变量。修改绑定后需要重新部署 Pages 项目，确保 Functions 获得新绑定。

## 访问入口

部署完成后，先登录原版 ImgBed 管理后台，再访问：

```
https://你的 Pages 域名/__r2-recovery/
```

页面及 API 都会独立执行管理员认证。若返回「未绑定 D1」或「未绑定 R2」，先检查 Pages 项目的绑定名称及部署环境。

## 恢复流程

1. 先备份 D1。
2. 确认 Pages 生产环境的 `img_d1` 和 `img_r2` 指向原版资源。
3. 登录原版后台。
4. 打开 `/__r2-recovery/`。
5. 扫描 R2，查看 D1 已有记录和缺失记录数量。
6. 确认扫描结果后，点击「恢复缺失记录」。
7. 恢复结束后，回到原版后台手动执行「重新索引」。

## 元数据限制

R2 对象通常只能提供 Key、大小、上传时间和 HTTP 元数据，不能还原原数据库中的原始文件名、上传 IP、地理位置、审核标签、用户标签、图片宽高和有效期等历史信息。若原记录曾设置有效期，恢复后无法自动恢复 ExpiresAt；请先确认待恢复对象中没有应当过期的文件，否则恢复记录会变成没有到期时间的记录。

扩展为恢复记录生成的字段：

- `FileName`：使用 R2 Key 最后一段作为文件名。R2 不保存原始文件名，因此无法保证恢复为上传时的原始显示名称。
- `Directory`：从 R2 Key 提取目录。
- `FileType`：优先使用 R2 HTTP Content-Type，否则按扩展名推断。
- `FileSize` / `FileSizeBytes`：使用 R2 对象大小计算。
- `TimeStamp`：使用 R2 对象上传时间（毫秒）。
- `Channel`：`CloudflareR2`。
- `ChannelName`：使用 `R2_env (recovered)` 标记；R2 对象不保存原始渠道名称，无法可靠还原上传时选择的渠道。
- `Label` / `ListType`：使用 `None` 默认值。
- `Tags`：空数组。
- `Recovery.MetadataIncomplete`：标记该记录由恢复工具生成，历史元数据不完整。

## 安全说明

- 本扩展只接受管理员认证；API Token 必须具有 `manage` 权限。
- 如果原版没有启用管理员认证，扩展拒绝执行。
- 扫描只读取 R2 和 D1；恢复只向 D1 插入缺失记录。
- 每批最多恢复 100 个 Key，D1 写入按 50 条一组提交。
- 不要将此入口配置为未受保护的其他域名或公开服务。
