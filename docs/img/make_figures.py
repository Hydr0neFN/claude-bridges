#!/usr/bin/env python3
"""Draw the README figures from figures.json."""
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

HERE = Path(__file__).resolve().parent
D = json.loads((HERE / "figures.json").read_text(encoding="utf-8"))

# Palette shared by all repos. OURS = our result; STOCK = baseline.
OURS, OURS_LIGHT, OURS_PALE = "#f47230", "#f9a77e", "#fcd3be"
STOCK, STOCK_DARK = "#8c8c8c", "#555555"
BLUE, SKY, GREEN, PURPLE = "#0072b2", "#56b4e9", "#009e73", "#cc79a7"
INK, MUTED = "#222222", "#666666"

plt.rcParams.update({
    "font.size": 11, "axes.titlesize": 12, "axes.labelsize": 11,
    "axes.edgecolor": "#cccccc", "axes.labelcolor": MUTED, "text.color": INK,
    "xtick.color": MUTED, "ytick.color": INK, "figure.dpi": 150, "savefig.dpi": 150,
    "axes.spines.top": False, "axes.spines.right": False, "axes.spines.left": False,
    "font.family": "DejaVu Sans",
})


def clean(ax, grid="x"):
    ax.grid(axis=grid, color="#e6e6e6", lw=0.8)
    ax.set_axisbelow(True)
    ax.tick_params(length=0)


def finish(fig, name, source, y=-0.06):
    fig.text(0.01, y, source, fontsize=8.5, color=MUTED, ha="left", va="top")
    fig.savefig(HERE / name, bbox_inches="tight", pad_inches=0.2, facecolor="white")
    plt.close(fig)


d = D["review_probe"]
rows = d["models"]
fig, ax = plt.subplots(figsize=(8, 4.2))
y = range(len(rows))
ax.barh(y, [r["seconds"] for r in rows],
        color=[OURS if r["found"] == d["bugs_total"] else STOCK for r in rows], height=0.65)
for i, r in enumerate(rows):
    ax.text(r["seconds"] + 0.6, i, f'{r["found"]}/{d["bugs_total"]} bugs, {r["seconds"]} s', va="center", fontsize=10)
ax.set_yticks(list(y), [f'{r["model"]}  ({r["via"]})' for r in rows])
ax.invert_yaxis()
ax.set_xlim(0, 56)
ax.set_xlabel("seconds to a full answer")
ax.set_title("Free models that answered found 6 or 7 of 7 planted bugs", loc="left")
clean(ax)
e = d["empty_reply"]
finish(fig, "free-models-review.png",
       f'2026-12-12, one review prompt, one run per model (lib/engines.js). Not shown: {e["model"]} via {e["via"]}, '
       f'empty reply after {e["seconds"]} s.')
