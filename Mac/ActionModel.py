# /// script
# requires-python = ">=3.11,<3.12"
# dependencies = ["coremltools==9.0","safetensors==0.8.0","numpy==2.4.6"]
# ///
"""Rebuild the optional Mac action model from the original checkpoint.

Run `uv run ActionModel.py model.safetensors Assets/Actions.mlmodelc` on Apple silicon.
The ordinary build uses the same model from the versioned release.
"""

import argparse
import hashlib
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import coremltools as ct
import numpy as np
from coremltools.converters.mil import Builder as mb
from coremltools.converters.mil.mil import types
from safetensors import safe_open

URL = "https://huggingface.co/facebook/vjepa2-vitl-fpc16-256-ssv2/resolve/4aa02df83918538fc21cfaf576382fa20e489a80/model.safetensors"
DIGEST = "35aeab96e8513d9cc60ee08c1642dd121c86452c926ce3599b3317896a320396"
SIDE = 160


def compressed(w):
    # Independent symmetric quantization for blocks of 32 weights per output channel.
    maximum = 7
    tiled = w.reshape(w.shape[0], -1, 32)
    scale = np.maximum(np.abs(tiled).max(2, keepdims=True) / maximum, 1.0e-7)
    q = np.clip(np.rint(tiled / scale), -maximum, maximum).astype("i1").reshape(w.shape)
    q = q.astype(types.nptype_from_builtin(types.int4))
    return mb.constexpr_blockwise_shift_scale(data=q, scale=scale[:, :, 0].astype("f2"))


def position(side):
    # Preserve the three axes and the frequency convention of the original encoder.
    grid = side // 16
    x = np.indices((8, grid, grid)).reshape(3, -1).T
    theta = x[:, :, None] * (10000.0 ** (-np.arange(10) / 10))
    pairs = np.tile(theta, (1, 1, 2)).reshape(1, 1, -1, 60)
    theta = np.pad(pairs, ((0, 0), (0, 0), (0, 0), (0, 4)))
    return np.cos(theta).astype("f2"), (np.sin(theta) * np.tile([-1, 1], 32)).astype("f2")


def build(f):
    side = SIDE

    def tensor(key):
        prefix = "" if key.startswith(("pooler.", "classifier.")) else "vjepa2.encoder."
        return f.get_tensor(prefix + key)

    def linear(x, k, projections=None):
        if projections:
            w, b = [
                np.concatenate([tensor(k + p + "." + tag) for p in projections], axis=0)
                for tag in ["weight", "bias"]
            ]
        else:
            w, b = tensor(k + ".weight"), tensor(k + ".bias")
        weight = w.astype("f2") if k == "classifier" else compressed(w)
        return mb.linear(x=x, weight=weight, bias=b.astype("f2"))

    def norm(x, k):
        return mb.layer_norm(
            x=x,
            axes=[-1],
            gamma=tensor(k + ".weight").astype("f2"),
            beta=tensor(k + ".bias").astype("f2"),
            epsilon=np.float16(1.0e-6),
        )

    def feed(x, p):
        return linear(mb.gelu(x=linear(x, p + "mlp.fc1")), p + "mlp.fc2")

    def heads(x, count):
        return mb.transpose(x=mb.reshape(x=x, shape=[1, count, 16, 64]), perm=[0, 2, 1, 3])

    def add(a, b):
        return mb.add(x=a, y=b)

    def mul(a, b):
        return mb.mul(x=a, y=b)

    count = 8 * (side // 16) ** 2

    def combine(q, k, v, length):
        h = mb.scaled_dot_product_attention(query=q, key=k, value=v)
        return mb.reshape(x=mb.transpose(x=h, perm=[0, 2, 1, 3]), shape=[1, length, 1024])

    @mb.program(
        input_specs=[mb.TensorSpec(shape=(8, 6, side, side), dtype=types.fp16)],
        opset_version=ct.target.macOS15,
    )
    def program(frames):
        C, S = position(side)
        coeff = mb.const(val=C)
        cross = mb.const(val=S)

        def rotate(x):
            y = mb.gather(x=x, indices=np.arange(64, dtype="i") ^ 1, axis=3)
            return add(mul(x, coeff), mul(y, cross))

        def layer(x, p, pool=False):
            name = p + ("self_attn." if pool else "attention.")
            n = p + ("layer_norm" if pool else "norm")
            qkv = linear(
                norm(x, n + "1"),
                name,
                ("q_proj", "k_proj", "v_proj") if pool else ("query", "key", "value"),
            )
            q, k, v = [heads(v, count) for v in mb.split(x=qkv, num_splits=3, axis=2)]
            if not pool:
                q, k = rotate(q), rotate(k)
            y = combine(q, k, v, count)
            h = add(x, linear(y, name + ("out_proj" if pool else "proj")))
            return add(h, feed(norm(h, n + "2"), p))

        # The time and channel axes of each tubelet are folded together.
        stem = "embeddings.patch_embeddings.proj."
        w = tensor(stem + "weight").transpose(0, 2, 1, 3, 4).reshape(1024, 6, 16, 16)
        x = mb.conv(
            x=frames,
            weight=w.astype("f2"),
            bias=tensor(stem + "bias").astype("f2"),
            strides=[16, 16],
        )
        x = mb.transpose(x=x, perm=[0, 2, 3, 1])
        x = mb.reshape(x=x, shape=[1, count, 1024])
        for i in range(24):
            x = layer(x, f"layer.{i}.")
        x = norm(x, "layernorm")
        for i in range(3):
            x = layer(x, f"pooler.self_attention_layers.{i}.", True)
        base = "pooler.cross_attention_layer."
        x = norm(x, base + "layer_norm1")
        query = tensor("pooler.query_tokens").astype("f2")
        prefix = base + "cross_attn."
        # Constant query. Evaluate it at export time.
        q = (
            tensor("pooler.query_tokens") @ tensor(prefix + "q_proj.weight").T
            + tensor(prefix + "q_proj.bias")
        ).reshape(1, 16, 1, 64)
        k, v = [heads(linear(x, prefix + ch + "_proj"), count) for ch in "kv"]
        z = add(query, combine(mb.const(val=q.astype("f2")), k, v, 1))
        z = add(z, feed(norm(z, base + "layer_norm2"), base))
        logits = linear(z, "classifier")
        y = mb.reshape(x=logits, shape=[174])
        return mb.cast(x=y, dtype="fp32", name="actions")

    return program


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkpoint", type=Path, help=URL)
    parser.add_argument("output", type=Path, help="New .mlmodelc directory")
    args = parser.parse_args()
    if args.output.exists() or args.output.suffix != ".mlmodelc":
        parser.error("Provide a new .mlmodelc path")
    with args.checkpoint.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != DIGEST:
            parser.error("Expected the checkpoint from " + URL)
    with safe_open(args.checkpoint, framework="np") as f:
        program = build(f)
    model = ct.convert(
        program,
        source="milinternal",
        convert_to="mlprogram",
        minimum_deployment_target=ct.target.macOS15,
        compute_precision=ct.precision.FLOAT32,
        skip_model_load=True,
    )
    model.short_description = "V-JEPA 2 · short action features"
    model.author = "Meta AI. Adapted to Apple silicon for Motif."
    model.license = "MIT"
    model.user_defined_metadata["Source"] = URL
    model.user_defined_metadata["Frames"] = "16"
    model.user_defined_metadata["SpatialSize"] = str(SIDE)
    model.user_defined_metadata["BlockBits"] = "4"
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory() as folder:
        package = Path(folder) / "Actions.mlpackage"
        model.save(str(package))
        subprocess.run(
            ["swift", "-", str(package), str(args.output)],
            input="""
import CoreML
import Foundation
let paths = CommandLine.arguments.dropFirst().map { URL(fileURLWithPath: $0) }
let compiled = try MLModel.compileModel(at: paths[0])
try FileManager.default.moveItem(at: compiled, to: paths[1])
""",
            text=True,
            check=True,
        )


if __name__ == "__main__":
    main()
