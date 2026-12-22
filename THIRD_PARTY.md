# Компоненты распознавателя

Библиотека [TinyASR](https://github.com/dkaraush/tinyasr/tree/b96f6cd1c8d98f86b74098f58cad70a89b64b7c6) и модели `en-ru-uk.tzf`, `tinypar.tpar` и `silero_vad.onnx` взяты из указанной ревизии без изменений. Лицензия TinyASR с моделями — [GPL-3.0-or-later](LICENSE). По данным авторов, для обучения использовался [YODAS v3](https://huggingface.co/datasets/espnet/yodas3) (ESPnet, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)); авторы отдельных записей перечислены в описании набора.

Для [Silero VAD](https://github.com/snakers4/silero-vad) и [base64 0.22.1](https://crates.io/crates/base64/0.22.1) действуют следующие уведомления MIT. Для base64 выбрана лицензия MIT.

```text
MIT License

Silero VAD: Copyright (c) 2020-present Silero Team
base64: Copyright (c) 2015 Alice Maz

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```
