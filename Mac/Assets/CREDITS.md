# SO-101 样片与标注

Luc Salommez 于 2026 年使用 LeRobot 录制并标注，按 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 授权。样片剪取了四组数据中前置相机拍摄的八次独立操作，按原速交错拼接并转码为 H.264。精简版缩放至 960 × 540。视频和下表所用的原始标注均来自以下数据集。

- [D1 · 蓝色方块入盒](https://huggingface.co/datasets/lsalomme/so101-d1v2-cube-pick-place)
- [D2 · 掀开耳机盒](https://huggingface.co/datasets/lsalomme/so101-d2v1-case-open)
- [D3 · 橙色笔入杯](https://huggingface.co/datasets/lsalomme/so101-d3v1-pen-cup)
- [D4 · 推动棋子罐](https://huggingface.co/datasets/lsalomme/so101-d4v1-push-box)

表中时间以秒为单位，区间含起点、不含终点。抓持或接触区间由原作者的手工标注按每秒 30 帧换算，四舍五入至百分之一秒。一次操作还包括接近目标、撤离等动作。

| 样片区间 | 原始集与演示编号 | 操作 | 抓持或接触区间 |
|---|---|---|---|
| 0–8 | D1 · 0 | 蓝色方块入盒 | 3.33–6.13 |
| 8–14 | D2 · 0 | 掀开耳机盒 | 11.50–12.40 |
| 14–22 | D1 · 1 | 蓝色方块入盒 | 17.87–20.23 |
| 22–31 | D3 · 0 | 橙色笔入杯 | 24.83–29.10 |
| 31–39 | D1 · 2 | 蓝色方块入盒 | 33.90–36.57 |
| 39–47 | D4 · 1 | 推动棋子罐 | 41.80–45.47 |
| 47–55 | D1 · 3 | 蓝色方块入盒 | 50.40–53.90 |
| 55–63 | D1 · 4 | 蓝色方块入盒 | 58.47–61.40 |

自动发现中的搬移动作排序使用了 Luc Salommez [SO-101 D5](https://huggingface.co/datasets/lsalomme/so101-d5v1-all-cubes) 录像的动作统计特征。[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。

## Motif Takes

「同色物体示例」的 12 段影片为 Motif 原创三维动画，以 MIT 许可提供。

The 12 videos in the color example are original 3D animations for Motif, distributed under the MIT license.
