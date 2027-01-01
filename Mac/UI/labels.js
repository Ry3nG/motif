'use strict';
// Bind only static labels, before user media or names enter the document.
const applyLanguage = (() => {
  const labels = {
    自动发现: 'Auto-find',
    '从当前视频选出参考动作，再在整批素材中查找': 'Pick a reference from this video and search the entire workspace',
    候选: 'Candidates',
    已选: 'Kept',
    选中可见项: 'Select visible',
    保留选区: 'Keep range',
    '撤销上次操作 U': 'Undo last action U',
    首帧: 'First frame',
    末帧: 'Last frame',
    预览片段: 'Preview clip',
    调整导出范围: 'Edit export range',
    '起点（秒）': 'Start (seconds)',
    '终点（秒）': 'End (seconds)',
    还原: 'Reset',
    '两端各加 0.5 秒': 'Add 0.5 s each side',
    应用: 'Apply',
    '点击「开始复核」，再按 K 保留或 X 跳过并前进，按 U 撤销。蓝色区间是当前片段，R 返回参考。可在「已选」中预览并修剪。将导出的 index.html 与编号视频放在同一文件夹内打开。':
      'Start a review. K keeps, X skips and both advance. U undoes. The current clip is blue. Press R to return to your reference. Preview and trim in Kept. Open index.html alongside the numbered exports.',
    切换素材: 'Switch videos',
    载入视频: 'Loading video',
    示例: 'Demo',
    '本机分析视频，偏好设置中可管理索引': 'Analyzed on this Mac. Manage indexes in Settings.',
    本机处理: 'On device',
    '偏好设置 · Settings ⌘,': 'Settings ⌘,',
    偏好设置: 'Settings',
    '使用指南与快捷键 ⌘/': 'Guide and shortcuts ⌘/',
    工作区与素材: 'Workspace and videos',
    工作区: 'Workspace',
    '追加视频…': 'Add videos…',
    '打开工作区…': 'Open workspace…',
    '另存工作区…': 'Save workspace as…',
    '打开一段或多段视频 ⌘O': 'Open one or more videos ⌘O',
    打开视频: 'Open videos',
    参考动作: 'Reference',
    退出对比: 'Exit comparison',
    '上一帧 ←': 'Previous frame ←',
    '播放或暂停 · 空格': 'Play or pause · Space',
    '下一帧 →': 'Next frame →',
    切换播放速度: 'Change playback speed',
    '循环当前片段 L': 'Loop current clip L',
    '切换静音 M': 'Toggle mute M',
    '与参考动作并排对比 C': 'Compare with reference C',
    '跳转到参考动作 R': 'Go to reference R',
    用播放头位置设置起点: 'Set start at playhead',
    用播放头位置设置终点: 'Set end at playhead',
    '在当前批次查找相似动作 ⌘↵': 'Search all videos in this workspace ⌘↵',
    查找相似动作: 'Find matches',
    '点击定位，拖动框选参考动作，滚动或用下方按钮缩放':
      'Click to seek, drag to select a reference, or scroll to zoom',
    '在时间轴上拖动，框选一次完整动作': 'Drag on the timeline to select one full action',
    缩小时间轴: 'Zoom out',
    显示整段视频: 'Show entire video',
    放大时间轴: 'Zoom in',
    相似片段: 'Matches',
    切换排序方式: 'Change sort order',
    相似度: 'Similarity',
    '0–100 的相似度分数，仅表示匹配程度。调低可看到更多候选。':
      'Similarity ranges from 0 to 100. Lower the minimum to see more candidates.',
    最低相似度: 'Min. similarity',
    全选: 'Select all',
    附带参考片段: 'Include reference',
    导出已选片段: 'Export selection',
    导出视频和对照页: 'Export clips and viewer',
    'MP4 · CSV · 离线对照页 index.html': 'MP4 · CSV · offline index.html',
    仅导出时间表: 'Export CSV only',
    'CSV 含文件名、起止时间和相似度': 'File names, time ranges and scores',
    松开以打开这批视频: 'Drop to open these videos',
    '发现动作，对齐比较': 'Find and compare movements',
    关闭: 'Close',
    '点「自动发现」，从当前视频选出参考动作，再在整批录像中查找。也可以在时间轴上框选一次动作，再点「查找相似动作」。':
      'Choose Auto-find to pick a repeating movement from this video and look for it across your workspace. Or drag across the timeline and choose Find matches.',
    '点双画面图标或按 C 比较。拖动曲线同时浏览两段，点「最大偏移」看节奏差异最明显的时刻。点「动作同步」可切换到等比例播放。无法可靠对齐时默认等比例。':
      'Press C to compare. Drag the curve to scrub both clips. Peak shift jumps to the largest timing difference. Click Action sync for linear playback. Motif uses linear timing if the alignment is uncertain.',
    '从「工作区」追加视频后，再查找一次即可纳入新素材。保存的 .motif 清单含本机路径和选择状态，请保留原视频。若视频移动或改名，打开清单时可重新定位。':
      'Use Workspace to add videos, then search again. A .motif file stores local paths and selections. Keep your original videos. You can relink moved or renamed files when reopening.',
    播放与暂停: 'Play or pause',
    空格: 'Space',
    逐帧移动: 'Step a frame',
    标记起止点: 'Set start or end',
    回到参考: 'Go to reference',
    查找相似: 'Find matches',
    并排对比: 'Compare',
    循环片段: 'Loop clip',
    导出已选: 'Export clips',
    保存工作区: 'Save workspace',
    打开工作区: 'Open workspace',
    '适合同一机位、相似构图的重复动作。建议选 1–15 秒。快速运动、遮挡和变换视角可能造成漏检。更换整批素材或退出前，请保存需要的工作区。':
      'For best results, select 1–15 seconds from a fixed camera. Fast movement, occlusion and viewpoint changes can hide matches. Save your workspace before replacing videos or quitting.',
    '所有分析在这台 Mac 上进行。Motif 不上传视频。可在偏好设置中管理本机索引。':
      'Motif analyzes videos on your Mac and never uploads them. Manage local indexes in Settings.',
    '演示素材改编自 Luc Salommez 的 SO-101 数据集，CC BY 4.0。':
      'Example adapted from Luc Salommez’s SO-101 dataset under CC BY 4.0.',
    '来源与许可见应用资源目录中的 CREDITS.md。':
      'See CREDITS.md in the app resources for sources and licenses.',
    '官网 ↗': 'Website ↗',
    '反馈问题 ↗': 'Report an issue ↗',
    '语言 / Language': 'Language',
    同色物体优先: 'Prefer matching colors',
    '优先匹配移动物体的颜色。已选片段不受影响。':
      'Give more weight to the color of moving objects. Your picks stay unchanged.',
    跨场景匹配: 'Match across scenes',
    '用「自动发现」或整段短片作参考时，可跨场景比较动作。适合每段 1–30 秒、各拍一次的素材。手动框选局部时只匹配该动作细节。':
      'Use Auto-find or select a whole short take to compare across scenes. Best with 1–30 seconds per file. Mark a smaller range to focus on its visual details.',
    保存本机索引: 'Keep indexes on this Mac',
    '重新打开相同视频时可加快搜索。索引只保存画面特征和校验信息。原视频、工作区与导出文件单独保存。':
      'Reuse visual features and checksums to search reopened videos faster. Clearing this data leaves videos, workspaces and exports intact.',
    清空索引: 'Clear indexes',
    '已关闭。原有索引仍在磁盘上，可以随时清空。':
      'Indexing is off. Existing indexes remain on disk until cleared.',
    '视频在本机处理，Motif 不收集使用数据。只有点击下方链接时才会打开浏览器。':
      'Videos stay on this Mac. Motif collects no usage data. The links below open in your browser only when clicked.',
    正在分析视频: 'Analyzing videos',
    取消: 'Cancel',
    打开文件夹: 'Show folder',
  };
  const bindings = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode,
      text = node.nodeValue,
      original = text.trim();
    if (Object.hasOwn(labels, original))
      bindings.push((en) => {
        node.nodeValue = en ? text.replace(original, labels[original]) : text;
      });
  }
  for (const key of ['title', 'aria-label']) {
    for (const el of document.querySelectorAll('[' + key + ']')) {
      const original = el.getAttribute(key);
      if (Object.hasOwn(labels, original))
        bindings.push((en) => el.setAttribute(key, en ? labels[original] : original));
    }
  }
  return (language) => {
    document.documentElement.lang = language === 'en' ? 'en' : 'zh-CN';
    bindings.forEach((update) => update(language === 'en'));
  };
})();
