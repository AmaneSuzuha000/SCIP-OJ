# SCIP-OJ · 工业工程与运筹优化教学平台

SCIP-OJ 帮助学生通过编程学习数学建模与优化求解，也为教师提供课堂作业、在线评测和成绩管理工具。无需在电脑上安装 Python 或求解器，即可在浏览器中运行教学案例。

**[进入在线平台](https://amanesuzuha000.github.io/SCIP-OJ/)** · [学习指南](docs/课程学习路径.md) · [学生指南](docs/学生指南.md) · [教师指南](docs/教师指南.md)

## 你可以在这里做什么

| 面向 | 使用方式 |
| --- | --- |
| 自学者 | 浏览 11 个交互式建模案例，运行代码、修改参数、比较方案 |
| 学生 | 加入课程，阅读题目，编写模型，本地自测并正式提交作业 |
| 教师与助教 | 管理班级、发布作业、设置考核规则、查看成绩和发起复判 |

学习案例与课程指南可直接浏览。正式作业和教学管理需要相应的课程授权；登录方式为 GitHub。

## 教学内容

目前提供 11 个教学案例，覆盖背包、指派、设施选址、装箱、流水车间调度、随机库存、运输、裁切下料、巡检回路、带容量配送和单机调度。P001（背包）和 P002（指派）支持正式在线作业评测，其余案例主要用于拓展学习。

- [拓展学习指南](docs/拓展学习指南.md)
- [课程实验与评价规范](docs/课程实验与评价规范.md)

## 练习与正式评测

浏览器本地练习使用 Pyodide 和面向教学的 PySCIPOpt 兼容接口（SciPy/HiGHS），便于快速验证建模思路。它不等同于完整原生 SCIP，练习结果不计成绩。

正式提交进入云端评测队列，在隔离容器中通过原生 PySCIPOpt 运行独立测试，并从格式、约束、整数性、最优性四方面给出反馈。实际课程成绩以教师设置和正式评测结果为准。系统异常不作为有效分数。

## 开发与维护

本仓库包含前端应用、课程内容、题面、评分程序和后端服务。

| 目录 | 内容 |
| --- | --- |
| `web/` | React、TypeScript 前端与浏览器 Python 运行环境 |
| `content/` | 交互式 Notebook 教学案例 |
| `docs/` | 教学使用指南与课程规范 |
| `problems/`、`judge/` | 题目、评分规则和隔离执行 |
| `supabase/` | 数据库迁移和 Edge Functions |
| `scripts/`、`tests/` | 内容生成、发布及自动化验证 |

本地开发需要 Node.js 22 和 Python 3.11+。完整云端评测还需配置独立 Supabase 项目、GitHub Actions 和 Docker，详见 [后端维护说明](supabase/functions/README.md)。

```bash
npm ci
npm --prefix web ci
npm --prefix web run dev
```

验证与构建：

```bash
npm test
npm run test:database
npm run test:parity
python scripts/check_notebooks_shim.py
npm --prefix web run typecheck
npm --prefix web test
npm --prefix web run build
python scripts/assemble_site.py --web-dist web/dist --output dist
```

修改课程文档、题面或 Notebook 后，请运行对应的生成脚本（gen-docs.mjs、gen-problems.mjs、gen-lessons.mjs）同步网页内容。

## 反馈

遇到平台使用问题、评测异常或文档错误，请联系任课教师或通过 [GitHub Issues](https://github.com/AmaneSuzuha000/SCIP-OJ/issues) 反馈。提交公开问题时请勿附带学号、私人代码、成绩、邀请码或密钥。
