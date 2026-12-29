# Biblioteca de câmera USB corrigida

`app/libs/uvcandroid-1.0.13-bulk.aar` é a [UVCAndroid 1.0.13](https://github.com/shiyinghan/UVCAndroid)
(Apache 2.0; libuvc BSD, libusb LGPL 2.1) recompilada com `bulk.patch`.

**Por quê:** a Osmo Pocket 4 envia o vídeo por um endpoint *bulk*. A versão original lê em blocos
de 16 KB e trata cada bloco como um pacote UVC completo. Se o pacote é maior, nenhum quadro se forma.
A correção remonta os pacotes e avisa a câmera quando o fluxo para.

**Para recompilar:** aplique `bulk.patch` na tag `1.0.13`, rode `ndk-build` (NDK 28) em
`libuvccamera/src/main/jni` e troque os `.so` do AAR publicado.

`bulk_test.c` compara o antes e o depois com fluxos simulados, compilado no computador junto com
o `stream.c` corrigido.
