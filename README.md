# site-utils

个人油猴（Tampermonkey）脚本集合仓库，用于增强各站点的浏览体验。

## 目录结构

```
site-utils/
├── README.md          # 项目说明
├── .gitignore         # Git 忽略规则
└── scripts/           # 油猴脚本存放目录
    └── *.user.js      # 各站点增强脚本
```

## 使用方式

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 浏览器扩展
2. 在 `scripts/` 目录下找到需要的脚本
3. 将脚本内容复制到 Tampermonkey 中，或直接通过 raw 链接安装

## 脚本命名规范

- 文件名使用 `站点名-功能描述.user.js` 格式
- 每个脚本头部包含标准 Tampermonkey metadata block（`@name`、`@match`、`@description` 等）
