# godot-docs

[English](README.md) · **简体中文**

面向 [DSH](https://github.com/deepseek-ai)（DeepSeek Harness）的离线 Godot 文档插件，提供
11 个 Agent 工具。文档随包分发——官方 Godot 4.7 文档源码，1597 页——因此 Agent 引用的是
真实页面，而不是凭记忆作答。

装好 bundle 就是全部步骤：不需要克隆文档仓库，也没有任何需要配置的东西。

```bash
dsh plugin --profile <profile> add git+https://github.com/TheoiNabiy/godot-docs-dsh-plugin.git
```

## 工具

| 工具 | 作用 |
| --- | --- |
| `godot_docs_search` | 全文检索，返回摘录与 `path#L开始-L结束` |
| `godot_docs_class` | 类参考：描述、祖先、子类、枚举、成员表 |
| `godot_docs_member` | 单个成员的完整信息：签名、默认值、参数、声明类 |
| `godot_docs_find_member` | 反查声明了某成员名的类 |
| `godot_docs_get` | 读取整页或某一节，带行号 |
| `godot_docs_code` | 官方示例代码：GDScript、C#、着色器、C++ |
| `godot_docs_conventions` | 某个主题的官方风格与项目组织规范 |
| `godot_docs_project_settings` | 查询项目设置文档，或校验 `project.godot` |
| `godot_docs_project_search` | 检索当前项目自己的源码 |
| `godot_docs_api_check` | 报告脚本与 `.tscn`/`.tres` 场景中查无此物的 API |
| `godot_docs_status` | 当前加载的文档、版本与索引来源 |

插件还会注入系统提示，让 Agent 在写 Godot 代码前先查文档与引擎自己的规范。

## 示例

```python
godot_docs_search(query="tilemap collision layer")               # 相关页面与摘录
godot_docs_class(class_name="CharacterBody2D")                   # 祖先、子类、枚举、成员
godot_docs_member(class_name="CharacterBody2D", member="move_and_slide")
godot_docs_conventions(topic="naming")                           # 官方 GDScript 风格指南
godot_docs_api_check(paths=["scripts/", "scenes/"])              # 引擎会拒绝的拼写错误
```

`godot_docs_api_check` 刻意保守：只报告类参考能证实的引用，所以"无问题"是有意义的结论。

## 文档版本

内置文档为 Godot **4.7**，也是工具唯一读取的来源——没有 `docsPath` 设置项，也没有任何工具参数
能改变它。更新文档：替换 `docs/` 后重建索引。

```bash
npm run build:index
```

`npm test` 会在 `data/docs-index.json.gz` 与 `docs/` 不一致时失败。

## 项目工具

`godot_docs_project_search`、`godot_docs_api_check`、`godot_docs_project_settings` 读的是
**当前项目**而不是文档：路径以会话工作区为基准，可用 `path=`/`paths=` 覆盖。

## 开发

```bash
npm test               # 41 项检查：注册、逐工具调用、内置性保证
npm run build:index    # 由 docs/ 重新生成 data/docs-index.json.gz
node test/bench.mjs    # 索引构建与检索耗时
```

## 许可

MIT。
