# Built-in semantic search

The default Docker image includes the following models and their tokenizer files. Model revisions and checksums are pinned in `server/src/local-semantic.mjs`.

| Component | Source | License |
| --- | --- | --- |
| Jina Embeddings v2 Base ZH | [Jina AI](https://huggingface.co/jinaai/jina-embeddings-v2-base-zh) | Apache-2.0 |
| BGE Small ZH v1.5 | [Beijing Academy of Artificial Intelligence](https://huggingface.co/BAAI/bge-small-zh-v1.5), [ONNX conversion by Xenova](https://huggingface.co/Xenova/bge-small-zh-v1.5) | MIT |
| Tokenizers.js | [Hugging Face](https://github.com/huggingface/tokenizers.js) | Apache-2.0 |
| ONNX Runtime | [Microsoft](https://github.com/microsoft/onnxruntime) | MIT |

The Apache License 2.0 text is included at `/app/node_modules/@huggingface/tokenizers/LICENSE` in the image. The MIT license text follows.

## MIT License

ONNX Runtime — Copyright (c) Microsoft Corporation.

[FlagEmbedding](https://github.com/FlagOpen/FlagEmbedding/blob/master/LICENSE) — Copyright (c) 2022 staoxiao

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
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
