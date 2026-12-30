# Motif

Find repeated movements in video. Let Motif pick an example or mark one yourself, then compare takes in sync. Everything runs on your device.

自动发现重复动作，或自己框选一次。同步比较不同片段，全程在本机处理。

[Try in browser · 在线试用](https://ry3ng.github.io/motif/try/)　·　[Mac](https://ry3ng.github.io/motif/guide/#download)　·　[Offline Web · 离线版](https://ry3ng.github.io/motif/guide/#offline)　·　[Guide · 使用指南](https://ry3ng.github.io/motif/guide/)　·　[Feedback · 反馈](https://github.com/Ry3nG/motif/issues)

**Mac** · Apple silicon, macOS 15+, Apple Command Line Tools. The first build downloads a verified 178 MB [action model](Mac/ActionModel.py).

    ./Mac/build.sh
    open Mac/build/Motif.app

**Web** · [localhost](http://127.0.0.1:8000/)

    python3 -m http.server 8000 --bind 127.0.0.1 --directory Web

[MIT](LICENSE) · [Models, runtime, fonts and footage](Web/NOTICE.md)
