    /* ------------------------------------------------------------- git window
     * On-demand "who introduced this line" panel. Opened from the editor context
     * menu / Alt+G; nothing here runs until the user asks for it.
     *
     * 对比视图（默认）—— 左侧列出该提交的全部文件，点一个文件，右侧看它的左右对照
     * Patch        —— 左侧是 git 信息（作者/时间/message），右侧是整个 diff；
     *                 默认只展开当前文件，其余折叠，可一键展开全部
     */

    const GIT_REASON_TEXT = {
      noRepo: '当前目录不是 Git 仓库（没有 .git），无法查询历史。',
      notTracked: '这个文件还没有被 Git 跟踪，查不到历史。',
      missing: '读不到这个文件。',
      uncommitted: '当前行是本地未提交的修改。',
      lineOutOfRange: '行号超出文件范围。',
      error: 'Git 查询失败。',
    };

    function gitDate(seconds) {
      const n = Number(seconds) || 0;
      if (n <= 0) return '';
      const d = new Date(n * 1000);
      const pad = (v) => String(v).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function copyText(text, done) {
      const value = String(text || '');
      if (value === '') return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          void navigator.clipboard.writeText(value).then(() => done?.(), () => done?.());
          return;
        }
      } catch { /* fall through */ }
      done?.();
    }

    function gitStatusLabel(status) {
      const map = { added: '新增', deleted: '删除', renamed: '改名', modified: '修改' };
      return map[status] || '';
    }

    function SlGitWindow({
      state,
      onClose,
      onMode,
      onSelectFile,
      onTogglePatchFile,
      onExpandAll,
      onCollapseAll,
      onRetry,
      onLater,
    }) {
      /* 尺寸按当前主窗口（面板区域）算，不是固定像素；拖动右下角可改。 */
      const [geom, setGeom] = useState(() => {
        const host = typeof document !== 'undefined' ? document.querySelector('.sl-layer') : null;
        const rect = host ? host.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
        const maxW = Math.max(560, Math.round(rect.width - 24));
        const maxH = Math.max(320, Math.round(rect.height - 32));
        const w = Math.min(Math.max(Math.round(rect.width * 0.9), 720), maxW);
        const h = Math.min(Math.max(Math.round(rect.height * 0.86), 420), maxH);
        return {
          w,
          h,
          x: Math.max(8, Math.round(rect.left + (rect.width - w) / 2)),
          y: Math.max(8, Math.round(rect.top + (rect.height - h) / 2)),
        };
      });
      const dragRef = useRef(null);
      const resizeRef = useRef(null);
      const bodyRef = useRef(null);
      const [copied, setCopied] = useState(false);
      const sideDragRef = useRef(null);
      const [sideW, setSideW] = useState(() => Math.max(240, Math.min(380, Math.round(geom.w * 0.36))));
      const [menu, setMenu] = useState(null);

      useEffect(() => {
        const move = (event) => {
          if (dragRef.current) {
            const d = dragRef.current;
            setGeom((prev) => ({
              ...prev,
              x: Math.max(0, Math.min(window.innerWidth - 200, d.x + event.clientX - d.sx)),
              y: Math.max(0, Math.min(window.innerHeight - 60, d.y + event.clientY - d.sy)),
            }));
            return;
          }
          if (sideDragRef.current) {
            const d = sideDragRef.current;
            setSideW(Math.max(200, Math.min(520, d.w + event.clientX - d.sx)));
            return;
          }
          if (resizeRef.current) {
            const r = resizeRef.current;
            setGeom((prev) => ({
              ...prev,
              w: Math.max(640, Math.min(window.innerWidth - prev.x - 8, r.w + event.clientX - r.sx)),
              h: Math.max(320, Math.min(window.innerHeight - prev.y - 8, r.h + event.clientY - r.sy)),
            }));
          }
        };
        const up = () => { dragRef.current = null; resizeRef.current = null; sideDragRef.current = null; };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        return () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
        };
      }, []);

      useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          }
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [onClose]);

      const startDrag = (event) => {
        if (event.button !== 0) return;
        dragRef.current = { x: geom.x, y: geom.y, sx: event.clientX, sy: event.clientY };
      };
      const startSideDrag = (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        sideDragRef.current = { w: sideW, sx: event.clientX };
      };
      const startResize = (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        resizeRef.current = { w: geom.w, h: geom.h, sx: event.clientX, sy: event.clientY };
      };

      const info = state?.info || null;
      const blame = info?.blame || null;
      const commit = state?.patch?.commit || info?.commit || null;
      const extras = state?.extras || null;
      const install = state?.install || null;
      const mode = state?.mode === 'patch' ? 'patch' : 'compare';
      const patchFiles = state?.patch?.files || [];
      const targetFile = (patchFiles.find((f) => f.path === (blame?.origFile || '')) || {}).path
        || blame?.origFile
        || info?.file?.rel
        || state?.path
        || '';
      const selectedRaw = state?.selectedFile || targetFile;
      const selected = patchFiles.some((item) => item.path === selectedRaw)
        ? selectedRaw
        : (patchFiles[0]?.path || '');
      const targetEntry = patchFiles.find((item) => item.path === targetFile) || null;
      const firstCommit = Array.isArray(state?.patch?.parents) && state.patch.parents.length === 0;
      const fileCreated = targetEntry !== null && targetEntry.status === 'added';
      const initialCommit = firstCommit || fileCreated;

      useEffect(() => {
        const host = bodyRef.current;
        if (!host) return;
        const hit = host.querySelector('.sl-git-row.target');
        if (hit && typeof hit.scrollIntoView === 'function') {
          hit.scrollIntoView({ block: 'center' });
        }
      }, [state?.patch, mode, selected]);

      useEffect(() => {
        if (menu === null) return undefined;
        const close = (event) => {
          if (event.target && typeof event.target.closest === 'function' && event.target.closest('.sl-git-menu')) return;
          setMenu(null);
        };
        document.addEventListener('pointerdown', close, true);
        return () => document.removeEventListener('pointerdown', close, true);
      }, [menu]);

      const headerLine = state?.path
        ? `${state.path}:${state.line ?? 1}${state.viewSha ? ` · 查看提交 ${state.viewSha.slice(0, 7)}` : ''}`
        : '';

      const copyHash = () => {
        copyText(commit?.sha || blame?.sha || '', () => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1200);
        });
      };

      const commitSide = () => {
        if (blame?.uncommitted === true) {
          return h('div', { className: 'sl-git-commitmsg' }, '这一行来自本地未提交的修改。');
        }
        if (commit === null) return h('div', { className: 'sl-git-state' }, '没有提交信息。');
        return h('div', { className: 'sl-git-commitmsg' },
          h('div', null,
            'commit ',
            h('button', {
              type: 'button',
              className: 'sl-git-hash inline',
              title: '点击复制完整 hash',
              onClick: copyHash,
            }, copied ? '已复制' : (commit.sha || '')),
          ),
          h('div', null, 'Author: ', `${commit.author} <${commit.authorEmail}>`),
          h('div', null, 'Date:   ', gitDate(commit.authorAt)),
          commit.committedAt && commit.committedAt !== commit.authorAt
            ? h('div', null, 'CommitDate: ', gitDate(commit.committedAt))
            : null,
          Array.isArray(state?.patch?.parents) && state.patch.parents.length > 0
            ? h('div', null, 'Parent: ', state.patch.parents.map((one) => String(one).slice(0, 8)).join(' '))
            : null,
          commit.committer && commit.committer !== commit.author
            ? h('div', null, 'Commit: ', `${commit.committer} <${commit.committerEmail}>`)
            : null,
          h('pre', { className: 'sl-git-commitbody' }, [commit.subject, commit.body].filter(Boolean).join('\n\n')),
          state?.patch?.stats
            ? h('div', { className: 'sl-git-commitstat' },
              `${state.patch.stats.files} 个文件变更，+${state.patch.stats.insertions} −${state.patch.stats.deletions}`)
            : null,
          initialCommit
            ? h('div', { className: 'sl-git-note new-file' },
              firstCommit
                ? '这是仓库的首次提交（创建初始文件），diff 主要是整文件新增。'
                : '这个文件由该提交首次创建，diff 主要是整文件新增。')
            : null,
        );
      };

      const hunksOf = (file) => (Array.isArray(file.hunks) && file.hunks.length > 0
        ? file.hunks
        : (state?.fileDiffs?.[file.path]?.hunks || []));
      const fileLoading = (file) => state?.fileDiffs?.[file.path]?.loading === true;
      const fileFailed = (file) => state?.fileDiffs?.[file.path]?.error != null;
      const rawTruncatedOf = (file) => file.rawTruncated === true || state?.fileDiffs?.[file.path]?.rawTruncated === true;
      const hunksTruncatedOf = (file) => file.hunksTruncated === true || file.truncated === true
        || state?.fileDiffs?.[file.path]?.hunksTruncated === true || state?.fileDiffs?.[file.path]?.truncated === true;

      const fileHead = (file, onClick) => {
        const hunks = hunksOf(file);
        let rows = 0;
        for (const hunk of hunks) rows += hunk.rows.length;
        const stat = file.added != null
          ? `${gitStatusLabel(file.status)} · +${file.added} −${file.deleted}`
          : `${gitStatusLabel(file.status)} · ${rows} 行`;
        return h('div', {
          className: 'sl-git-filehead',
          title: file.path,
          onClick,
        },
        h('span', { className: 'sl-git-fname' }, `diff --git a/${file.oldPath || file.path} b/${file.path}`),
        h('span', { className: 'sl-git-fstat' }, stat),
        );
      };

      const unifiedBody = (file) => {
        if (file.binary === true) return h('div', { className: 'sl-git-state' }, '二进制文件，无法显示 diff。');
        if (fileLoading(file)) return h('div', { className: 'sl-git-state' }, '正在加载这个文件的 diff…');
        if (fileFailed(file)) return h('div', { className: 'sl-git-state' }, '取 diff 失败，点文件头重试。');
        const rawDiff = state?.fileDiffs?.[file.path]?.raw;
        const rawNote = rawTruncatedOf(file)
          ? h('div', { className: 'sl-git-state' }, 'diff 太长，已截断显示。')
          : null;
        const hunksNote = hunksTruncatedOf(file)
          ? h('div', { className: 'sl-git-state' }, 'diff 太长，已截断显示。')
          : null;
        if (typeof rawDiff === 'string' && rawDiff.trim() !== '') {
          return h(Fragment, null,
            h('pre', { className: 'sl-git-raw' },
              rawDiff.split('\n').map((line, index) => {
                let tone = 'ctx';
                if (/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename)/u.test(line)) tone = 'meta';
                else if (line.startsWith('@@')) tone = 'hunk';
                else if (line.startsWith('+')) tone = 'add';
                else if (line.startsWith('-')) tone = 'del';
                return h('div', { key: `raw-${index}`, className: `sl-git-raw-line ${tone}` }, line === '' ? ' ' : line);
              }),
            ),
            rawNote,
          );
        }
        const hunks = hunksOf(file);
        if (hunks.length === 0) {
          return h('div', { className: 'sl-git-state' },
            '这个文件尚未加载，点击文件头加载 diff。');
        }
        return h(Fragment, null,
          h('div', { className: 'sl-git-diff unified' },
            hunks.map((hunk, hi) => h(Fragment, { key: `h${hi}` },
              h('div', { className: 'sl-git-hunk' }, `@@ -${hunk.oldStart} +${hunk.newStart} @@`),
              hunk.rows.map((row, ri) => {
                const isTarget = file.path === targetFile && row.newNo > 0
                  && row.newNo === blame?.origLine;
                return h('div', {
                  key: `r${hi}:${ri}`,
                  className: `sl-git-row ${row.type}${isTarget ? ' target' : ''}`,
                },
                h('span', { className: 'sl-git-no' }, row.oldNo > 0 ? String(row.oldNo) : ''),
                h('span', { className: 'sl-git-no' }, row.newNo > 0 ? String(row.newNo) : ''),
                h('span', { className: 'sl-git-sign' }, row.type === 'add' ? '+' : row.type === 'del' ? '-' : ''),
                h('span', { className: 'sl-git-code' }, row.type === 'del' ? row.old : row.new),
                );
              }),
            )),
          ),
          hunksNote,
        );
      };

      const splitBody = (file) => {
        if (file.binary === true) return h('div', { className: 'sl-git-state' }, '二进制文件，无法显示 diff。');
        if (fileLoading(file)) return h('div', { className: 'sl-git-state' }, '正在加载这个文件的 diff…');
        if (fileFailed(file)) return h('div', { className: 'sl-git-state' }, '取 diff 失败。');
        const hunks = hunksOf(file);
        if (hunks.length === 0) return h('div', { className: 'sl-git-state' }, '这个文件没有文本改动。');
        return h(Fragment, null,
          h('div', { className: 'sl-git-diff split' },
            hunks.map((hunk, hi) => h(Fragment, { key: `ch${hi}` },
              h('div', { className: 'sl-git-hunk' }, `@@ -${hunk.oldStart} +${hunk.newStart} @@`),
              hunk.rows.map((row, ri) => {
                const isTarget = file.path === targetFile && row.newNo > 0
                  && row.newNo === blame?.origLine;
                return h('div', {
                  key: `cr${hi}:${ri}`,
                  className: `sl-git-row ${row.type}${isTarget ? ' target' : ''}`,
                },
                h('span', { className: 'sl-git-no' }, row.oldNo > 0 ? String(row.oldNo) : ''),
                h('span', { className: 'sl-git-sign' }, row.type === 'del' ? '-' : ''),
                h('span', { className: 'sl-git-code old' }, row.old || ' '),
                h('span', { className: 'sl-git-no' }, row.newNo > 0 ? String(row.newNo) : ''),
                h('span', { className: 'sl-git-sign' }, row.type === 'add' ? '+' : ''),
                h('span', { className: 'sl-git-code new' }, row.new || ' '),
                );
              }),
            )),
          ),
          hunksTruncatedOf(file) ? h('div', { className: 'sl-git-state' }, 'diff 太长，已截断显示。') : null,
        );
      };

      const sidePanel = () => {
        if (mode === 'patch') {
          return h(Fragment, null,
            commitSide(),
          );
        }
        return h('div', { className: 'sl-git-files' },
          patchFiles.map((file) => h('button', {
            key: file.path,
            type: 'button',
            className: `sl-git-filepick${file.path === selected ? ' active' : ''}`,
            title: file.path,
            onClick: () => onSelectFile(file.path),
          },
          h('span', { className: 'sl-git-fname' }, file.path),
          h('span', { className: 'sl-git-fstat' }, gitStatusLabel(file.status)),
          )),
        );
      };

      const mainPanel = () => {
        if (state?.patchLoading === true) return h('div', { className: 'sl-git-state' }, '正在取 diff…');
        if (patchFiles.length === 0) return h('div', { className: 'sl-git-state' }, '这个提交没有改动。');
        const patch = state?.patch || null;
        const banner = patch !== null && (patch.initial === true
          || (patch.stats && (patch.stats.files > 6 || patch.stats.insertions + patch.stats.deletions > 300)))
          ? h('div', { className: 'sl-git-note' },
            patch.initial === true
              ? `初始提交：${patch.stats?.files ?? patchFiles.length} 个文件，+${patch.stats?.insertions ?? 0} −${patch.stats?.deletions ?? 0}。这是从无到有的提交，为避免一次性生成巨大 diff，只自动加载当前文件；点其他文件头按需加载。`
              : `本次提交较大：${patch.stats?.files ?? patchFiles.length} 个文件，+${patch.stats?.insertions ?? 0} −${patch.stats?.deletions ?? 0}。只自动加载当前文件；点其他文件头按需加载（右键可批量展开前 12 个）。`)
          : null;
        if (mode === 'patch') {
          return h(Fragment, null,
            banner,
            patchFiles.map((file) => {
              const keys = state?.patchOpen || {};
              const open = Object.prototype.hasOwnProperty.call(keys, file.path)
                ? keys[file.path] === true
                : file.path === targetFile;
              return h('div', { key: file.path, className: `sl-git-file${open ? ' open' : ''}` },
                fileHead(file, () => onTogglePatchFile(file.path)),
                open ? unifiedBody(file) : null,
              );
            }),
            state?.patch?.truncated === true
              ? h('div', { className: 'sl-git-state' }, 'diff 太长，已截断显示。')
              : null,
          );
        }
        const file = patchFiles.find((item) => item.path === selected) || null;
        if (file === null) return h('div', { className: 'sl-git-state' }, '选一个文件查看对比。');
        return splitBody(file);
      };

      let body = null;
      if (state?.loading === true) {
        body = h('div', { className: 'sl-git-state' }, '正在查询 Git 历史…');
      } else if (state?.error === 'noGit' && install) {
        body = h('div', { className: 'sl-git-state sl-git-install' },
          h('div', { className: 'sl-git-install-title' }, install.title || '没有找到 git'),
          h('div', { className: 'sl-git-install-text' }, install.text || ''),
          install.commands.map((one) => h('div', { key: one.command, className: 'sl-git-cmd' },
            h('span', { className: 'sl-git-cmd-label' }, one.label),
            h('code', null, one.command),
            h('button', {
              type: 'button',
              className: 'sl-btn',
              onClick: () => copyText(one.command, () => {}),
            }, '复制'),
          )),
          install.note ? h('div', { className: 'sl-git-install-note' }, install.note) : null,
          h('button', { type: 'button', className: 'sl-btn primary', onClick: onRetry }, '重新检测'),
        );
      } else if (state?.error) {
        body = h('div', { className: 'sl-git-state' },
          h('div', null, GIT_REASON_TEXT[state.error] || 'Git 查询失败。'),
          h('button', { type: 'button', className: 'sl-btn', onClick: onRetry }, '重试'),
        );
      } else if (info) {
        body = h(Fragment, null,
          h('div', { className: 'sl-git-toolbar' },
            h('button', {
              type: 'button',
              className: `sl-btn${mode === 'patch' ? ' primary' : ''}`,
              onClick: () => onMode('patch'),
              disabled: blame?.uncommitted === true,
            }, 'Patch'),
            h('button', {
              type: 'button',
              className: `sl-btn${mode === 'compare' ? ' primary' : ''}`,
              onClick: () => onMode('compare'),
              disabled: blame?.uncommitted === true,
            }, '对比视图'),
          ),
          h('div', { className: 'sl-git-main' },
            h('div', { className: 'sl-git-side', style: { width: `${sideW}px` } }, sidePanel()),
            h('div', { className: 'sl-git-divider', title: '拖动调整信息栏宽度', onPointerDown: startSideDrag }),
            h('div', {
              className: 'sl-git-mainbody',
              ref: bodyRef,
              onContextMenu: (event) => {
                if (mode !== 'patch') return;
                event.preventDefault();
                setMenu({ x: event.clientX, y: event.clientY });
              },
            }, mainPanel()),
          ),
          h('div', { className: 'sl-git-stats' },
            blame?.uncommitted === true
              ? '这一行来自本地未提交的修改。'
              : extras === null
                ? `该提交在这个文件里 +${info.stats?.introduced ?? 0} 行；正在统计当前仍归属它的行…`
                : `该提交在这个文件里 +${info.stats?.introduced ?? 0} 行；当前仍归属它的行 ${extras.surviving ?? 0} 行。`,
            blame?.origFile && blame.origFile !== info.file.rel
              ? h('span', { className: 'sl-git-badge', title: `引入时的文件：${blame.origFile}` }, `当时文件 ${blame.origFile}`)
              : null,
            info.shallow ? h('span', { className: 'sl-git-badge warn', title: '浅克隆：更早的历史不可用' }, '浅克隆') : null,
            blame?.viaMerges?.length ? h('span', { className: 'sl-git-badge', title: '已跳过合并提交，回溯到原始提交' }, '已跳过合并') : null,
            Array.isArray(extras?.later) && extras.later.length > 0
              ? h('span', { className: 'sl-git-later' },
                '后续变更：',
                extras.later.map((row) => h('button', {
                  key: row.sha,
                  type: 'button',
                  className: 'sl-git-later-one',
                  title: `${row.sha} · ${row.subject}`,
                  onClick: () => onLater(row.sha),
                }, row.short)),
              )
              : null,
          ),
        );
      }

      return h('div', { className: 'sl-git-layer', onPointerDown: (event) => event.stopPropagation() },
        h('div', {
          className: 'sl-git-win',
          style: { left: `${geom.x}px`, top: `${geom.y}px`, width: `${geom.w}px`, height: `${geom.h}px` },
        },
        h('div', { className: 'sl-git-head', onPointerDown: startDrag },
          h('span', { className: 'sl-git-head-title' }, 'Git 信息'),
          h('span', { className: 'sl-git-head-path' }, headerLine),
          h('button', {
            type: 'button',
            className: 'sl-git-close',
            title: '关闭（Esc）',
            onClick: onClose,
          }, '×'),
        ),
        h('div', { className: 'sl-git-content' }, body),
        menu !== null ? h('div', {
          className: 'sl-git-menu',
          style: { left: `${Math.max(4, menu.x - geom.x)}px`, top: `${Math.max(4, menu.y - geom.y)}px` },
        },
        h('button', {
          type: 'button',
          onClick: () => { setMenu(null); onExpandAll?.(); },
        }, '展开所有 diff'),
        h('button', {
          type: 'button',
          onClick: () => { setMenu(null); onCollapseAll?.(); },
        }, '折叠所有 diff'),
        ) : null,
        h('div', { className: 'sl-git-resize', title: '拖动调整窗口大小', onPointerDown: startResize }),
        ),
      );
    }
