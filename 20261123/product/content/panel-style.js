// 面板样式：注入 Shadow DOM，隔离公众号后台自身样式
window.__MPI_CSS__ = `
:host { all: initial; }
.mpi-panel {
  position: fixed; right: 16px; top: 76px; width: 344px;
  max-height: calc(100vh - 100px); display: flex; flex-direction: column;
  background: #ffffff; border: 1px solid #e5e6eb; border-radius: 10px;
  box-shadow: 0 10px 30px rgba(31, 35, 41, .16); overflow: hidden;
  font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  color: #1f2329; z-index: 2147483000;
}
.mpi-head {
  display: flex; align-items: center; gap: 8px; padding: 10px 12px;
  background: #f7f8fa; border-bottom: 1px solid #e5e6eb;
  cursor: move; user-select: none; touch-action: none;
}
.mpi-panel.dragging { box-shadow: 0 16px 40px rgba(31, 35, 41, .26); }
.mpi-title { font-weight: 600; font-size: 13px; }
.mpi-badge {
  font-size: 11px; padding: 1px 6px; border-radius: 10px;
  background: #f2f3f5; color: #86909c; white-space: nowrap;
}
.mpi-badge.ok { background: #e8f7ee; color: #0a8f4b; }
.mpi-badge.warn { background: #fff3e8; color: #d25f00; }
.mpi-icon {
  margin-left: auto; border: 0; background: transparent; cursor: pointer;
  font-size: 15px; line-height: 1; color: #4e5969; padding: 2px 4px;
}
.mpi-body { padding: 10px 12px 12px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; }
.mpi-panel.collapsed .mpi-body { display: none; }
.mpi-row { display: flex; gap: 8px; }
.mpi-btn {
  flex: 1; padding: 7px 8px; border-radius: 6px; border: 1px solid #dcdfe6;
  background: #fff; color: #1f2329; cursor: pointer; font-size: 12.5px;
}
.mpi-btn:hover:not(:disabled) { border-color: #07c160; color: #07c160; }
.mpi-btn:disabled { opacity: .5; cursor: not-allowed; }
.mpi-btn.mpi-primary { background: #07c160; border-color: #07c160; color: #fff; font-weight: 600; }
.mpi-btn.mpi-primary:hover:not(:disabled) { background: #06ad56; color: #fff; }
.mpi-input {
  width: 100%; min-height: 76px; resize: vertical; box-sizing: border-box;
  border: 1px solid #dcdfe6; border-radius: 6px; padding: 8px; font-size: 12.5px;
  font-family: inherit; color: #1f2329; outline: none;
}
.mpi-input:focus { border-color: #07c160; }
.mpi-meta { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: #86909c; }
.mpi-link { border: 0; background: transparent; color: #86909c; cursor: pointer; font-size: 12px; padding: 0; }
.mpi-link:hover { color: #f53f3f; }
.mpi-list {
  border: 1px solid #e5e6eb; border-radius: 6px; max-height: 220px; overflow-y: auto;
  background: #fafbfc;
}
.mpi-list:empty::after {
  content: "插槽为空：添加链接或图片，每个插槽对应一篇文章";
  display: block; padding: 16px 10px; text-align: center; color: #a8abb2; font-size: 12px;
}
.mpi-item {
  display: flex; align-items: flex-start; gap: 6px; padding: 6px 8px;
  border-bottom: 1px solid #f0f1f3; background: #fff;
}
.mpi-item:last-child { border-bottom: 0; }
.mpi-idx { flex: 0 0 18px; color: #a8abb2; font-size: 11px; padding-top: 1px; }
.mpi-label { flex: 1; min-width: 0; }
.mpi-name-row { display: flex; align-items: flex-start; gap: 4px; }
.mpi-kind {
  flex: 0 0 auto; font-size: 10px; line-height: 16px; padding: 0 4px;
  border-radius: 3px; background: #eef4ff; color: #2d6cdf; margin-top: 1px;
}
.mpi-kind.image { background: #fff3e8; color: #d25f00; }
.mpi-name { font-size: 12px; color: #1f2329; word-break: break-all; min-width: 0; }
.mpi-sub { font-size: 11px; color: #a8abb2; margin-top: 2px; word-break: break-all; }
.mpi-err { font-size: 11px; color: #f53f3f; margin-top: 2px; word-break: break-all; }
.mpi-status { flex: 0 0 auto; font-size: 11px; color: #86909c; padding-top: 1px; }
.mpi-status.fetching, .mpi-status.inserting { color: #ff7d00; }
.mpi-status.ok { color: #0a8f4b; }
.mpi-status.fail { color: #f53f3f; }
.mpi-ops { flex: 0 0 auto; display: flex; gap: 2px; }
.mpi-op {
  border: 0; background: transparent; color: #86909c; cursor: pointer;
  font-size: 12px; padding: 0 3px; line-height: 1.4;
}
.mpi-op:hover { color: #07c160; }
.mpi-op.mpi-del:hover { color: #f53f3f; }
.mpi-cfg {
  font-size: 11.5px; color: #86909c; background: #f7f8fa;
  border: 1px solid #e5e6eb; border-radius: 6px; padding: 5px 8px;
  word-break: break-all;
}
.mpi-cfg.ok { color: #0a8f4b; background: #e8f7ee; border-color: #b7ebc6; }
.mpi-log {
  border: 1px solid #e5e6eb; border-radius: 6px; background: #1f2329;
  color: #d9d9d9; font: 11px/1.6 Consolas, Monaco, monospace;
  max-height: 132px; overflow-y: auto; padding: 6px 8px; white-space: pre-wrap;
  word-break: break-all;
}
.mpi-log:empty::after { content: "等待操作…"; color: #6b7280; }
.mpi-tip { font-size: 11px; color: #a8abb2; line-height: 1.5; }
`;
