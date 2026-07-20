# GitHub 发布步骤

仓库已经清理为单一公开历史。首次发布前，在 GitHub 创建一个空仓库，不要自动生成 README、License 或 `.gitignore`。

## 推送源码

将占位地址替换为实际仓库地址：

```powershell
git remote add origin <YOUR_REPOSITORY_URL>
git push -u origin main
git push origin v1.1.0
```

推送前可再次确认公开文件：

```powershell
git status --short
git ls-files
git log --oneline --decorate --all
```

## 发布便携版

便携 ZIP 不进入 Git 历史。先重新构建并计算校验值：

```powershell
npm run package
Get-FileHash release\本地相册备份-win32-x64.zip -Algorithm SHA256
```

在 GitHub 的 Releases 页面为现有标签 `v1.1.0` 创建 Release，上传：

```text
release/本地相册备份-win32-x64.zip
```

Release 描述中同时公布版本号、SHA-256、Windows 11 x64 要求，以及仓库需位于支持硬链接的本地磁盘这一限制。

如果已经安装 GitHub CLI，也可以在添加并推送远程后执行：

```powershell
gh release create v1.1.0 "release\本地相册备份-win32-x64.zip" --title "本地相册备份 1.1.0" --notes "首个公开版本，校验值见发布说明。"
```
