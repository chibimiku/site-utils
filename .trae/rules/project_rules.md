# site-utils 项目规则

## 项目概述

这是一个个人油猴（Tampermonkey）脚本集合仓库，仓库地址：`https://github.com/chibimiku/site-utils`。所有脚本放置在 `scripts/` 目录下，用于增强各个站点的浏览体验。

## 目录结构

```
site-utils/
├── README.md          # 项目说明
├── .gitignore         # Git 忽略规则
└── scripts/           # 油猴脚本存放目录
    └── *.user.js      # 各站点增强脚本
```

## 代码规范

### 油猴脚本

1. 所有脚本放在 `scripts/` 目录下
2. 文件命名：`站点名-功能描述.user.js`
3. 每个脚本必须包含标准的 Tampermonkey metadata block：
   ```
   // ==UserScript==
   // @name         脚本名称
   // @namespace    https://github.com/chibimiku/site-utils
   // @version      1.0
   // @description  功能描述
   // @author       chibimiku
   // @match        匹配的 URL 模式
   // @grant        需要的权限
   // ==/UserScript==
   ```

### 通用规则

- 使用 JavaScript (ES6+) 编写脚本
- 如需依赖第三方库，使用 `@require` 引入 CDN 资源
- 不要引入 `node_modules`，此项目不使用 npm 包管理
- 脚本应当是自包含的，不依赖项目内其他模块
