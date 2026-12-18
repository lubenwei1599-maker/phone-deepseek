# 第三方库说明

这个页面内置了下面两个开源库，离线也能正常显示回答格式。它们只在浏览器里运行，不会联网上传任何内容。

| 文件 | 项目 | 用途 | 许可 |
|---|---|---|---|
| `marked.min.js` | [marked](https://github.com/markedjs/marked) 15.0.12 | 把 AI 回复里的 Markdown 显示成标题、列表、代码块、表格 | MIT |
| `purify.min.js` | [DOMPurify](https://github.com/cure53/DOMPurify) 3.2.4 | 清洗渲染后的 HTML，防止回复里的代码被当作网页脚本执行 | Apache-2.0 / MPL-2.0 |

各库的版权和许可声明保留在对应文件头部。
