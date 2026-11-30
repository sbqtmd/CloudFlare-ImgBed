# R2 文件记录恢复扩展

这是一个独立 Cloudflare Worker，用于扫描原版 ImgBed 绑定的 R2 Bucket，并将缺失的文件记录补录到原版 D1 的 `files` 表。

## 特性

- 独立 Worker，不修改原版任何文件。
- 复用原版 `authenticate()` 管理员认证逻辑，要求 `manage` 权限。
- 只扫描 R2 对象元信息，不下载文件内容。
- 分页扫描，逐批查询 D1。
- 使用 `INSERT OR IGNORE`，不会覆盖已有 D1 记录。
- 恢复前再次执行 R2 `head()`，确认对象仍然存在。
- 不修改、不删除、不重新上传 R2 对象。
- 不自动重建图库索引；恢复后由管理员在原版后台手动执行「重新索引」。

## 部署前提

1. 原版 ImgBed 使用 D1，且 D1 中已存在原版数据库表结构。
2. 原版 ImgBed 使用的 D1 和 R2 Bucket 可以绑定到此扩展 Worker。
3. 管理员认证已在原版启用。
4. 将此扩展 Worker 绑定到原站域名的 `/__r2-recovery*` 路径，使浏览器携带原版的 `admin_session` Cookie。

## 配置

编辑本目录的 `wrangler.toml`：

- `routes`：把 `example.com` 改为原版 ImgBed 域名。
- `database_name` / `database_id`：填写原版 D1 数据库信息。
- `bucket_name`：填写原版 R2 Bucket 名称。

不要创建新的 D1 或 R2 资源；必须绑定原版正在使用的资源。

## 部署

在仓库根目录执行：

```bash
npx wrangler deploy --config extensions/r2-recovery/wrangler.toml
```

部署后访问：

```
https://你的原版域名/__r2-recovery/
```

访问页面前请先登录原版管理后台。扩展 API 也会独立执行管理员认证。

## 恢复流程

1. 先备份 D1。
2. 登录原版后台。
3. 打开 `/__r2-recovery/`。
4. 扫描 R2，查看 D1 已有记录和缺失记录数量。
5. 点击「恢复缺失记录」。
6. 恢复结束后，回到原版后台手动执行「重新索引」。

## 元数据限制

R2 对象通常只能提供 Key、大小、上传时间和 HTTP 元数据，不能还原原数据库中的原始文件名、上传 IP、地理位置、审核标签、用户标签、图片宽高和有效期等信息。若原记录曾设置有效期，恢复后无法自动恢复 ExpiresAt；请先确认待恢复对象中没有应当过期的文件，否则恢复记录会变成没有到期时间的记录。

扩展为恢复记录生成的字段：

- `FileName`：使用 R2 Key 最后一段作为文件名。若原上传采用默认命名方式，Key 中可能包含时间数字前缀；R2 不保存原始文件名，因此无法保证恢复为上传时的原始显示名称。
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

- 本扩展只接受管理员认证；API Token 必须具有 manage 权限。
- 如果原版没有启用管理员认证，扩展拒绝执行。
- 扫描只读取 R2 和 D1；恢复只向 D1 插入缺失记录。
- 每批最多恢复 100 个 Key，D1 写入按 50 条一组提交。
- 不要将此扩展公开挂载到未受保护的其他域名。
