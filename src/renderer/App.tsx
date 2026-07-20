import { useCallback, useEffect, useRef, useState } from 'react';
import type { BackupProgress, DeviceFolder, HealthIssue, Layout, MediaItem, MediaType, MigrationProgress, PortableDevice, RepositoryStatus } from '../shared/types';

type Page = 'backup' | 'library' | 'health' | 'settings';

const transportNames: Record<PortableDevice['transport'], string> = { PTP: '照片传输 PTP', MTP: '文件传输 MTP', WPD_UNKNOWN: '未知 WPD' };

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB']; let current = value; let index = 0;
  while (current >= 1024 && index < units.length - 1) { current /= 1024; index += 1; }
  return `${current >= 10 || index === 0 ? current.toFixed(0) : current.toFixed(1)} ${units[index]}`;
}

function formatDate(value: string | null): string {
  if (!value) return '日期未知';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(date);
}

function deviceDescription(device: PortableDevice): string {
  const manufacturer = device.manufacturer.trim(); const model = device.model.trim();
  return model.toLocaleLowerCase().startsWith(manufacturer.toLocaleLowerCase()) ? model : [manufacturer, model].filter(Boolean).join(' ');
}

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export function App() {
  const [page, setPage] = useState<Page>('backup');
  const [repository, setRepository] = useState<RepositoryStatus | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [devices, setDevices] = useState<PortableDevice[]>([]);
  const [selectedDevice, setSelectedDevice] = useState<string>('');
  const [folders, setFolders] = useState<DeviceFolder[]>([]);
  const [progress, setProgress] = useState<BackupProgress | null>(null);
  const [media, setMedia] = useState<MediaItem[]>([]);
  const [mediaDevices, setMediaDevices] = useState<Array<{ id: number; name: string; shortId: string }>>([]);
  const [filterDevice, setFilterDevice] = useState<number | undefined>();
  const [filterType, setFilterType] = useState<MediaType | undefined>();
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [totalMedia, setTotalMedia] = useState(0);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [migration, setMigration] = useState<MigrationProgress | null>(null);
  const [issues, setIssues] = useState<HealthIssue[]>([]);
  const libraryLoadingRef = useRef(false);
  const libraryGeneration = useRef(0);
  const active = progress?.status === 'running' || progress?.status === 'pending' || progress?.status === 'cancelling';
  const migrationLocked = migration !== null && !['awaiting-source-decision', 'completed'].includes(migration.phase);

  const run = useCallback(async <T,>(operation: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true); setError('');
    try { return await operation(); } catch (caught) { setError(errorMessage(caught)); return undefined; } finally { setBusy(false); }
  }, []);

  const refreshRepository = useCallback(async () => {
    const status = await run(() => window.albumBackup.repository.status());
    if (status) setRepository(status);
  }, [run]);

  const refreshDevices = useCallback(async () => {
    if (!repository?.available || active) return;
    try {
      const result = await window.albumBackup.devices.list(); setDevices(result);
      if (selectedDevice && !result.some((item) => item.id === selectedDevice)) { setSelectedDevice(''); setFolders([]); }
    } catch (caught) { setError(errorMessage(caught)); }
  }, [repository?.available, selectedDevice, active]);

  useEffect(() => { void refreshRepository(); }, [refreshRepository]);
  useEffect(() => {
    void window.albumBackup.repository.migrationStatus().then(setMigration).catch((caught) => setError(errorMessage(caught)));
    return window.albumBackup.repository.onMigrationProgress((next) => {
      setMigration(next);
      if (next?.phase === 'awaiting-source-decision' || next === null) void refreshRepository();
    });
  }, [refreshRepository]);
  useEffect(() => {
    if (!repository?.available || active) return;
    void refreshDevices(); const timer = window.setInterval(() => void refreshDevices(), 15_000);
    return () => window.clearInterval(timer);
  }, [repository?.available, refreshDevices, active]);
  useEffect(() => window.albumBackup.backup.onProgress((next) => { setProgress(next); if (next.status === 'completed') void refreshRepository(); }), [refreshRepository]);

  useEffect(() => {
    if (!selectedDevice) { setFolders([]); return; }
    void run(async () => { const result = await window.albumBackup.devices.folders(selectedDevice); setFolders(result); });
  }, [selectedDevice, run]);

  const loadLibraryPage = useCallback(async (offset: number, reset: boolean) => {
    if (!repository?.available || (!reset && libraryLoadingRef.current)) return;
    const generation = reset ? ++libraryGeneration.current : libraryGeneration.current;
    libraryLoadingRef.current = true; setLibraryLoading(true);
    const query = { limit: 120, offset } as { limit: number; offset: number; deviceId?: number; mediaType?: MediaType; search?: string };
    if (filterDevice !== undefined) query.deviceId = filterDevice;
    if (filterType !== undefined) query.mediaType = filterType;
    if (appliedSearch) query.search = appliedSearch;
    try {
      if (reset) {
        const [items, total, sourceDevices] = await Promise.all([window.albumBackup.media.query(query), window.albumBackup.media.count(query), window.albumBackup.media.devices()]);
        if (generation !== libraryGeneration.current) return;
        setTotalMedia(total); setMediaDevices(sourceDevices); setMedia(items);
      } else {
        const items = await window.albumBackup.media.query(query);
        if (generation !== libraryGeneration.current) return;
        setMedia((current) => [...current, ...items.filter((item) => !current.some((existing) => existing.id === item.id))]);
      }
    } catch (caught) { setError(errorMessage(caught)); }
    finally {
      if (generation === libraryGeneration.current) { libraryLoadingRef.current = false; setLibraryLoading(false); }
    }
  }, [repository?.available, filterDevice, filterType, appliedSearch]);

  useEffect(() => { if (page === 'library') void loadLibraryPage(0, true); }, [page, filterDevice, filterType, appliedSearch, progress?.status === 'completed' ? progress.taskId : '', loadLibraryPage]);

  const selectedFolders = folders.filter((folder) => folder.selected).map((folder) => folder.objectId);
  const progressPercent = progress && progress.totalFiles ? Math.round(progress.completedFiles / progress.totalFiles * 100) : 0;

  async function createRepository(layout: Layout) {
    const status = await run(() => window.albumBackup.repository.create(layout)); if (status) setRepository(status);
  }

  async function chooseRepository() {
    const status = await run(() => window.albumBackup.repository.chooseExisting()); if (status) setRepository(status);
  }

  async function startBackup() {
    if (!selectedDevice) return;
    const status = await window.albumBackup.repository.status();
    if (!status.available) { setRepository(status); return; }
    const result = await run(() => window.albumBackup.backup.start(selectedDevice, selectedFolders));
    if (result) setProgress({ taskId: result.taskId, status: 'pending', currentFile: '', completedFiles: 0, totalFiles: 0, copiedBytes: 0, totalBytes: 0, skippedFiles: 0, failedFiles: 0, message: '正在启动备份…' });
  }

  async function scanHealth(full: boolean) { const result = await run(() => window.albumBackup.health.scan(full)); if (result) setIssues(result); }

  async function migrationAction(operation: () => Promise<MigrationProgress | null>) {
    const result = await run(operation); if (result !== undefined) setMigration(result);
  }

  function cancelBackup() {
    if (!progress || progress.status === 'cancelling') return;
    const taskId = progress.taskId;
    setProgress((current) => current?.taskId === taskId ? { ...current, status: 'cancelling', currentFile: '', message: '正在取消备份并释放手机连接…' } : current);
    void window.albumBackup.backup.cancel(taskId).catch((caught) => setError(errorMessage(caught)));
  }

  function applyLibrarySearch() {
    const normalized = search.trim();
    if (normalized === appliedSearch) void loadLibraryPage(0, true);
    else setAppliedSearch(normalized);
  }

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark">◉</div><div><strong>本地相册备份</strong><span>PRIVATE PHOTO VAULT</span></div></div>
      <nav>
        <Nav active={page === 'backup'} icon="backup" label="备份" onClick={() => setPage('backup')} />
        <Nav active={page === 'library'} icon="library" label="照片库" onClick={() => setPage('library')} />
        <Nav active={page === 'health'} icon="health" label="仓库健康" onClick={() => setPage('health')} />
        <Nav active={page === 'settings'} icon="settings" label="仓库设置" onClick={() => setPage('settings')} />
      </nav>
      <div className="privacy-note"><span>●</span><div><b>完全本地</b><small>照片不会离开这台电脑</small></div></div>
    </aside>
    <main className="main-content">
      <header className="topbar">
        <div><h1>{page === 'backup' ? '备份手机相册' : page === 'library' ? '照片库' : page === 'health' ? '仓库健康' : '仓库设置'}</h1><p>{repository?.path ?? '尚未选择备份仓库'}</p></div>
        <div className={`repo-pill ${repository?.available ? 'ok' : ''}`}><span />{repository?.available ? '仓库可用' : '需要仓库'}</div>
      </header>
      {error && <div className="error-banner"><span>!</span><p>{error}</p><button onClick={() => setError('')}>关闭</button></div>}
      {migration && <MigrationBanner progress={migration} busy={busy} pause={() => void migrationAction(() => window.albumBackup.repository.pauseMigration(migration.operationId))} resume={() => void migrationAction(() => window.albumBackup.repository.resumeMigration(migration.operationId))} abandon={() => void migrationAction(() => window.albumBackup.repository.abandonMigration(migration.operationId))} resolve={(action) => void migrationAction(() => window.albumBackup.repository.resolveMigratedSource(migration.operationId, action))} />}
      {repository?.recoveryOperationId && <div className="recovery-banner"><div><b>发现未完成的布局转换</b><p>上次转换可能因关机或磁盘断开而中止。</p></div><button onClick={() => void run(async () => { await window.albumBackup.layout.recover('rollback'); await refreshRepository(); })}>回滚</button><button className="primary" onClick={() => void run(async () => { await window.albumBackup.layout.recover('resume'); await refreshRepository(); })}>继续</button></div>}
      {repository?.available && page === 'backup' && <BackupPage devices={devices} selectedDevice={selectedDevice} setSelectedDevice={setSelectedDevice} folders={folders} setFolders={setFolders} refreshDevices={refreshDevices} active={active || migrationLocked} progress={progress} progressPercent={progressPercent} onStart={() => void startBackup()} onCancel={cancelBackup} />}
      {repository?.available && page === 'library' && <LibraryPage media={media} total={totalMedia} loading={libraryLoading} devices={mediaDevices} filterDevice={filterDevice} setFilterDevice={setFilterDevice} filterType={filterType} setFilterType={setFilterType} search={search} setSearch={setSearch} refresh={applyLibrarySearch} loadMore={() => void loadLibraryPage(media.length, false)} openMedia={(item) => void window.albumBackup.media.openExternal(item.id).catch((caught) => setError(errorMessage(caught)))} />}
      {repository?.available && page === 'health' && <HealthPage issues={issues} busy={busy || migrationLocked} scan={scanHealth} repair={(id) => void run(async () => { await window.albumBackup.health.repair(id); await scanHealth(false); })} />}
      {repository?.available && page === 'settings' && <SettingsPage repository={repository} busy={busy || migrationLocked} migration={migration} convert={(target) => void run(async () => { await window.albumBackup.layout.convert(target); await refreshRepository(); })} startMigration={() => void migrationAction(() => window.albumBackup.repository.startMigration())} />}
    </main>
    {repository && !repository.available && <RepositoryWizard status={repository} busy={busy} create={createRepository} choose={chooseRepository} />}
  </div>;
}

type NavIconName = 'backup' | 'library' | 'health' | 'settings';

function NavIcon({ name }: { name: NavIconName }) {
  const common = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  return <span className="nav-icon" aria-hidden="true"><svg viewBox="0 0 24 24" {...common}>
    {name === 'backup' && <><rect x="6" y="2.75" width="12" height="15.5" rx="2.5" /><path d="M9.25 21.25h5.5M12 6v7m0 0-2.6-2.6M12 13l2.6-2.6" /></>}
    {name === 'library' && <><rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="8.25" cy="9" r="1.35" /><path d="m5.75 17 4.1-4 2.8 2.55 2.35-2.3L18.5 17" /></>}
    {name === 'health' && <><path d="M12 2.75 19 5.6v5.2c0 4.45-2.75 7.9-7 10.45-4.25-2.55-7-6-7-10.45V5.6L12 2.75Z" /><path d="m8.75 11.8 2.1 2.1 4.5-4.55" /></>}
    {name === 'settings' && <><path d="M4 7h9M17 7h3M4 17h3M11 17h9M4 12h3M11 12h9" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="12" r="2" /><circle cx="9" cy="17" r="2" /></>}
  </svg></span>;
}

function Nav({ active, icon, label, onClick }: { active: boolean; icon: NavIconName; label: string; onClick(): void }) {
  return <button className={active ? 'nav-item active' : 'nav-item'} onClick={onClick}><NavIcon name={icon} /><span className="nav-label">{label}</span></button>;
}

function MigrationBanner({ progress, busy, pause, resume, abandon, resolve }: { progress: MigrationProgress; busy: boolean; pause(): void; resume(): void; abandon(): void; resolve(action: 'keep' | 'delete'): void }) {
  const active = ['inventorying', 'copying', 'verifying', 'switching'].includes(progress.phase);
  const recoverable = progress.phase === 'paused' || progress.phase === 'failed';
  const deciding = progress.phase === 'awaiting-source-decision';
  const percent = progress.totalBytes > 0 ? Math.min(100, Math.round(progress.copiedBytes / progress.totalBytes * 100)) : 0;
  return <section className={`migration-banner ${progress.phase}`}><div className="migration-title"><div><b>{progress.message}</b><small>{progress.currentPath || `${progress.sourcePath} → ${progress.targetPath}`}</small></div><strong>{progress.phase === 'verifying' || progress.phase === 'switching' || deciding ? '100%' : `${percent}%`}</strong></div><div className="migration-track"><i style={{ width: `${progress.phase === 'inventorying' ? 8 : progress.phase === 'verifying' || progress.phase === 'switching' || deciding ? 100 : percent}%` }} /></div><div className="migration-meta"><span>{progress.completedFiles} / {progress.totalFiles} 个文件</span><span>{formatBytes(progress.copiedBytes)} / {formatBytes(progress.totalBytes)}</span><div>{active && progress.phase !== 'switching' && <button disabled={busy} onClick={pause}>暂停迁移</button>}{recoverable && <><button disabled={busy} onClick={abandon}>放弃并清理</button><button className="primary" disabled={busy} onClick={resume}>继续迁移</button></>}{deciding && <><button disabled={busy} onClick={() => resolve('keep')}>保留原仓库</button><button className="danger" disabled={busy} onClick={() => resolve('delete')}>删除原仓库</button></>}</div></div></section>;
}

function RepositoryWizard({ status, busy, create, choose }: { status: RepositoryStatus; busy: boolean; create(layout: Layout): void; choose(): void }) {
  const [layout, setLayout] = useState<Layout>('by-device');
  return <div className="wizard-backdrop"><section className="wizard-card">
    <div className="wizard-icon">▣</div><h2>连接你的备份仓库</h2><p>照片和视频只保存在你选择的本地磁盘。新仓库会创建为固定名称 <code>BackupRepository</code>。</p>
    {status.error && <div className="wizard-error">{status.error}</div>}
    <div className="layout-choice"><label className={layout === 'by-device' ? 'chosen' : ''}><input type="radio" checked={layout === 'by-device'} onChange={() => setLayout('by-device')} /><b>按设备整理</b><small>每台手机一个文件夹，重复内容使用硬链接</small></label><label className={layout === 'flat' ? 'chosen' : ''}><input type="radio" checked={layout === 'flat'} onChange={() => setLayout('flat')} /><b>全部平铺</b><small>所有唯一媒体集中在 Media 文件夹</small></label></div>
    <div className="wizard-actions"><button disabled={busy} onClick={choose}>选择现有仓库</button><button className="primary" disabled={busy} onClick={() => create(layout)}>创建备份仓库</button></div>
    <div className="bitlocker-note">仓库内容不加密。敏感照片建议保存到启用 BitLocker 的磁盘。</div>
  </section></div>;
}

interface BackupPageProps {
  devices: PortableDevice[]; selectedDevice: string; setSelectedDevice(value: string): void;
  folders: DeviceFolder[]; setFolders(value: DeviceFolder[]): void; refreshDevices(): Promise<void>;
  active: boolean; progress: BackupProgress | null; progressPercent: number; onStart(): void; onCancel(): void;
}

function BackupPage(props: BackupPageProps) {
  const device = props.devices.find((item) => item.id === props.selectedDevice);
  return <div className="page-stack">
    <section className="hero-card"><div><span className="eyebrow">USB · WINDOWS PORTABLE DEVICES</span><h2>{props.devices.length ? '选择一台已连接的手机' : '连接手机，开始安全备份'}</h2><p>支持安卓照片传输（PTP）和文件传输（MTP）。请保持手机解锁，并允许电脑访问照片。</p></div><button disabled={props.active} onClick={() => void props.refreshDevices()}>↻ 刷新设备</button></section>
    <section className="panel"><div className="section-title"><div><h3>已连接设备</h3><p>一次只备份一台手机，避免 USB 传输互相干扰。</p></div><span>{props.devices.length} 台</span></div>
      <div className="device-grid">{props.devices.map((item) => <button key={item.id} className={props.selectedDevice === item.id ? 'device-card selected' : 'device-card'} onClick={() => props.setSelectedDevice(item.id)}><div className="phone-icon">▯</div><div><b>{item.name}</b><p>{deviceDescription(item)}</p><span className={`transport ${item.transport.toLowerCase()}`}>{transportNames[item.transport]}</span></div><small>{item.shortId}</small></button>)}{!props.devices.length && <div className="empty-device"><div>USB</div><p>暂未发现手机</p><small>连接后选择 PTP 或 MTP，并解锁屏幕</small></div>}</div>
    </section>
    {device && <section className="panel"><div className="section-title"><div><h3>选择备份文件夹</h3><p>已默认勾选 DCIM 和 Pictures；其他目录由你决定。</p></div><span>{props.folders.filter((item) => item.selected).length} 个已选</span></div>
      <div className="folder-list">{props.folders.map((folder, index) => <label key={folder.objectId}><input type="checkbox" checked={folder.selected} disabled={props.active} onChange={(event) => props.setFolders(props.folders.map((item, current) => current === index ? { ...item, selected: event.target.checked } : item))} /><span className="folder-icon">▰</span><div><b>{folder.name}</b><small>{folder.path}</small></div></label>)}</div>
      <div className="backup-action"><div><b>只复制，不删除手机文件</b><small>传输完成后将重新读取并校验 SHA-256</small></div><button className="primary large" disabled={props.active || !props.folders.some((item) => item.selected)} onClick={props.onStart}>开始备份</button></div>
    </section>}
    {props.progress && <section className={`progress-card ${props.progress.status}`}><div className="progress-head"><div><b>{props.progress.message}</b><small>{props.progress.currentFile}</small></div><strong>{props.progress.status === 'cancelling' ? '取消中' : `${props.progressPercent}%`}</strong></div><div className="progress-track"><i style={{ width: `${props.progress.status === 'cancelling' ? 100 : props.progressPercent}%` }} /></div><div className="progress-meta"><span>{props.progress.completedFiles} / {props.progress.totalFiles} 个文件</span><span>{formatBytes(props.progress.copiedBytes)} / {formatBytes(props.progress.totalBytes)}</span><span>跳过 {props.progress.skippedFiles} · 失败 {props.progress.failedFiles}</span>{props.progress.status === 'cancelling' ? <em>正在释放 WPD 连接，请稍候…</em> : props.active && <button onClick={props.onCancel}>取消备份</button>}</div></section>}
  </div>;
}

interface LibraryProps { media: MediaItem[]; total: number; loading: boolean; devices: Array<{ id: number; name: string; shortId: string }>; filterDevice: number | undefined; setFilterDevice(value: number | undefined): void; filterType: MediaType | undefined; setFilterType(value: MediaType | undefined): void; search: string; setSearch(value: string): void; refresh(): void; loadMore(): void; openMedia(item: MediaItem): void }
function LibraryPage(props: LibraryProps) {
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = sentinel.current; if (!element || props.media.length >= props.total) return;
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting) && !props.loading) props.loadMore(); }, { rootMargin: '700px' });
    observer.observe(element); return () => observer.disconnect();
  }, [props.media.length, props.total, props.loading, props.loadMore]);
  return <div className="page-stack"><section className="filterbar"><input value={props.search} onChange={(event) => props.setSearch(event.target.value)} onKeyDown={(event) => event.key === 'Enter' && props.refresh()} placeholder="搜索文件名…" /><select value={props.filterDevice ?? ''} onChange={(event) => props.setFilterDevice(event.target.value ? Number(event.target.value) : undefined)}><option value="">全部设备</option>{props.devices.map((device) => <option key={device.id} value={device.id}>{device.name} · {device.shortId}</option>)}</select><select value={props.filterType ?? ''} onChange={(event) => props.setFilterType((event.target.value || undefined) as MediaType | undefined)}><option value="">图片和视频</option><option value="image">仅图片</option><option value="video">仅视频</option></select><button className="primary" onClick={props.refresh}>筛选</button></section>
    <div className="library-summary"><b>已显示 {props.media.length} / {props.total} 项</b><span>向下滚动会自动加载全部媒体，实体布局不会影响设备筛选</span></div>
    <section className="media-grid">{props.media.map((item) => <button key={item.id} className="media-card" aria-label={`使用系统默认应用打开 ${item.originalName}`} onClick={() => props.openMedia(item)}><MediaThumbnail item={item} /><div><b title={item.originalName}>{item.originalName}</b><small>{formatDate(item.capturedAt)} · {formatBytes(item.size)}</small><small>{item.devices.map((device) => device.name).join('、')}</small></div></button>)}{!props.media.length && !props.loading && <div className="empty-library"><div>▦</div><h3>照片库还是空的</h3><p>完成第一次手机备份后，媒体会出现在这里。</p></div>}</section>
    <div ref={sentinel} className="library-loader">{props.loading ? <><i />正在加载缩略图索引…</> : props.media.length < props.total ? <button onClick={props.loadMore}>继续加载</button> : props.total > 0 ? '已加载全部媒体' : ''}</div>
  </div>;
}

function MediaThumbnail({ item }: { item: MediaItem }) {
  const [failed, setFailed] = useState(false);
  return <div className="media-thumb">{failed ? <div className="thumb-unavailable"><b>无法预览</b><small>可打开原文件</small></div> : <img src={item.thumbnailUrl} alt="" loading="lazy" onError={() => setFailed(true)} />}<span>{item.mediaType === 'video' ? '▶' : '⌕'}</span>{item.missing && <i>文件缺失</i>}</div>;
}

function HealthPage({ issues, busy, scan, repair }: { issues: HealthIssue[]; busy: boolean; scan(full: boolean): void; repair(id: string): void }) {
  return <div className="page-stack"><section className="hero-card health-hero"><div><span className="eyebrow">INTEGRITY & HARD LINKS</span><h2>确认每一份备份都仍然完整</h2><p>快速检查路径和硬链接；完整检查还会重新计算所有文件的 SHA-256，耗时更长。</p></div><div><button disabled={busy} onClick={() => scan(false)}>快速检查</button><button className="primary" disabled={busy} onClick={() => scan(true)}>完整检查</button></div></section>
    <section className="panel"><div className="section-title"><div><h3>检查结果</h3><p>{issues.length ? `发现 ${issues.length} 个需要关注的问题` : '未发现问题，或尚未执行检查。'}</p></div></div><div className="issue-list">{issues.map((issue) => <article key={issue.id}><span>!</span><div><b>{issue.message}</b><small>{issue.relativePath}</small></div>{issue.repairable && <button onClick={() => repair(issue.id)}>自动修复</button>}</article>)}{!issues.length && <div className="health-ok">✓<div><b>仓库状态清爽</b><small>建议定期执行完整检查。</small></div></div>}</div></section>
  </div>;
}

function SettingsPage({ repository, busy, migration, convert, startMigration }: { repository: RepositoryStatus; busy: boolean; migration: MigrationProgress | null; convert(layout: Layout): void; startMigration(): void }) {
  const target: Layout = repository.layout === 'flat' ? 'by-device' : 'flat';
  return <div className="page-stack"><section className="panel settings-card"><div><span className="eyebrow">PHYSICAL STORAGE LAYOUT</span><h2>实体存储布局</h2><p>当前模式：<b>{repository.layout === 'flat' ? '全部平铺' : '按设备分目录'}</b></p></div><div className="layout-preview"><div className={repository.layout === 'flat' ? 'active' : ''}><b>Media/</b><small>IMG_001.jpg<br />VID_002.mp4</small></div><span>⇄</span><div className={repository.layout === 'by-device' ? 'active' : ''}><b>Devices/</b><small>Android_A_A1B2/<br />Android_B_F9E8/</small></div></div><button className="primary" disabled={busy} onClick={() => convert(target)}>转换为{target === 'flat' ? '平铺模式' : '分设备模式'}</button><small>转换只移动目录项和硬链接，不重新复制媒体。中断后可以继续或回滚。</small></section>
    <section className="panel migrate-card"><div><span className="eyebrow">SAFE REPOSITORY MIGRATION</span><h2>迁移备份仓库</h2><p>复制全部原始媒体和元数据，保留创建/修改日期与硬链接，并在 SHA-256 校验完成后切换。</p></div><button className="primary" disabled={busy || migration !== null} onClick={startMigration}>{migration ? '已有迁移任务' : '选择新位置并迁移'}</button><small>目标位置不能已有 BackupRepository。缩略图缓存会在新仓库按需重建。</small></section>
    <section className="panel security-card"><h3>数据保护边界</h3><div><span>✓</span><p><b>手机端只读</b><small>软件从不删除手机上的照片或视频。</small></p></div><div><span>✓</span><p><b>仓库媒体只读</b><small>编辑前请复制到仓库外，避免修改共享硬链接。</small></p></div><div><span>i</span><p><b>普通文件，不做应用内加密</b><small>需要隐私保护时，请为仓库磁盘启用 BitLocker。</small></p></div></section>
  </div>;
}
