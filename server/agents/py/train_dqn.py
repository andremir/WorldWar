"""Train a DQN to play WorldWar (step 3 of the arena build).

    python3 agents/py/train_dqn.py --episodes 25

A small PyTorch Q-network (24 -> 64 -> 16) with a replay buffer, target
network and epsilon-greedy exploration learns to pick macro-actions against
scripted opponents. Training curves go to MLflow (experiment 'worldwar-dqn')
when MLFLOW_TRACKING_URI is set; the trained net is exported as plain JSON
(agents/results/dqn.json) so the TypeScript arena can field it:

    npx tsx agents/arena.ts --brain agents/results/dqn.json
"""
import argparse
import json
import os
import random
from collections import deque

import numpy as np
import torch
import torch.nn as nn

from worldwar_env import WorldWarEnv, OBS_DIM, N_ACTIONS

try:
    import mlflow
    MLFLOW = os.environ.get("MLFLOW_TRACKING_URI")
    if MLFLOW:
        mlflow.set_tracking_uri(MLFLOW)
        mlflow.set_experiment("worldwar-dqn")
except Exception:
    MLFLOW = None

HIDDEN = 64


class QNet(nn.Module):
    def __init__(self, obs_dim=OBS_DIM, n_actions=N_ACTIONS):
        super().__init__()
        self.l1 = nn.Linear(obs_dim, HIDDEN)
        self.l2 = nn.Linear(HIDDEN, n_actions)

    def forward(self, x):
        return self.l2(torch.relu(self.l1(x)))


def export_json(net, path, provenance=None):
    """Arena-compatible export: q = b2 + w2 @ relu(b1 + w1 @ x).
    Includes training provenance so a brain is a citable artifact."""
    state = {k: v.detach().numpy() for k, v in net.state_dict().items()}
    out = {
        "w1": state["l1.weight"].tolist(), "b1": state["l1.bias"].tolist(),
        "w2": state["l2.weight"].tolist(), "b2": state["l2.bias"].tolist(),
        **({"provenance": provenance} if provenance else {}),
    }
    with open(path, "w") as f:
        json.dump(out, f)


def masked_argmax(q, mask):
    """Highest-Q LEGAL action (illegal moves are never offered to the game)."""
    q = q.clone()
    q[~torch.tensor(mask)] = -1e9
    return int(q.argmax())


def run(episodes, steps, eval_episodes, seed=7, out_path=None):
    random.seed(seed); np.random.seed(seed); torch.manual_seed(seed)
    env = WorldWarEnv(steps=steps)
    obs, info = env.reset()
    obs_dim, n_actions = len(obs), env.action_space.n
    print(f"env: obs_dim={obs_dim}, n_actions={n_actions} (masked)", flush=True)
    net, target = QNet(obs_dim, n_actions), QNet(obs_dim, n_actions)
    target.load_state_dict(net.state_dict())
    opt = torch.optim.Adam(net.parameters(), lr=1e-3)
    buf = deque(maxlen=20_000)
    gamma, batch = 0.99, 64
    eps, eps_min, eps_decay = 1.0, 0.08, 0.93
    run_ctx = mlflow.start_run(run_name=f"dqn-{episodes}ep") if MLFLOW else None
    if run_ctx:
        mlflow.log_params({"episodes": episodes, "steps": steps, "hidden": HIDDEN,
                           "gamma": gamma, "batch": batch})

    step_total = 0
    idle_actions = 0
    for ep in range(episodes):
        obs, info = env.reset()
        mask = info["action_mask"]
        ep_reward, losses = 0.0, []
        done = False
        while not done:
            legal = [i for i, ok in enumerate(mask) if ok]
            if random.random() < eps:
                action = random.choice(legal)
            else:
                with torch.no_grad():
                    action = masked_argmax(net(torch.tensor(obs)), mask)
            if action == 0:
                idle_actions += 1
            nobs, reward, done, _, info = env.step(action)
            next_mask = info["action_mask"]
            # The transition keeps the NEXT state's legal mask: the Bellman
            # target must maximize over actions actually available in s2,
            # or Q-values of illegal actions leak into training.
            buf.append((obs, action, reward, nobs, done, next_mask))
            mask = next_mask
            obs = nobs
            ep_reward += reward
            step_total += 1

            if len(buf) >= batch:
                sample = random.sample(buf, batch)
                s = torch.tensor(np.array([x[0] for x in sample]))
                a = torch.tensor([x[1] for x in sample])
                r = torch.tensor([x[2] for x in sample], dtype=torch.float32)
                s2 = torch.tensor(np.array([x[3] for x in sample]))
                d = torch.tensor([x[4] for x in sample], dtype=torch.float32)
                m2 = torch.tensor(np.array([x[5] for x in sample], dtype=bool))
                q = net(s).gather(1, a.unsqueeze(1)).squeeze(1)
                with torch.no_grad():
                    q2_all = target(s2)
                    q2_all = q2_all.masked_fill(~m2, float("-inf"))
                    q2 = q2_all.max(1).values
                    # A state with no legal action contributes 0 future value.
                    q2 = torch.where(torch.isinf(q2), torch.zeros_like(q2), q2)
                tgt = r + gamma * q2 * (1 - d)
                loss = nn.functional.smooth_l1_loss(q, tgt)
                opt.zero_grad(); loss.backward(); opt.step()
                losses.append(float(loss))
            if step_total % 250 == 0:
                target.load_state_dict(net.state_dict())

        eps = max(eps_min, eps * eps_decay)
        print(f"ep {ep:3d}  reward {ep_reward:8.1f}  eps {eps:.2f}  loss {np.mean(losses) if losses else 0:.4f}", flush=True)
        if run_ctx:
            mlflow.log_metrics({"ep_reward": ep_reward, "epsilon": eps,
                                "loss": float(np.mean(losses)) if losses else 0.0}, step=ep)

    # Greedy evaluation vs a random policy, same conditions (both masked).
    def rollout(pick):
        obs, info = env.reset()
        mask = info["action_mask"]
        total, done = 0.0, False
        while not done:
            obs, r, done, _, info = env.step(pick(obs, mask))
            mask = info["action_mask"]
            total += r
        return total

    greedy = [rollout(lambda o, m: masked_argmax(net(torch.tensor(o)), m)) for _ in range(eval_episodes)]
    rand = [rollout(lambda o, m: random.choice([i for i, ok in enumerate(m) if ok])) for _ in range(eval_episodes)]
    print(f"idle-action rate during training: {idle_actions / max(1, step_total) * 100:.1f}%", flush=True)
    print(f"eval: DQN {np.mean(greedy):.1f} vs random {np.mean(rand):.1f}  "
          f"({(np.mean(greedy) / max(1e-9, np.mean(rand)) - 1) * 100:+.0f}%)", flush=True)
    if run_ctx:
        mlflow.log_metrics({"eval_dqn": float(np.mean(greedy)), "eval_random": float(np.mean(rand))})
        mlflow.end_run()

    out = out_path or os.path.join(os.path.dirname(__file__), "..", "results", "dqn.json")
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    export_json(net, out, provenance={
        "seed": int(seed), "episodes": int(episodes), "steps": int(steps), "hidden": int(HIDDEN),
        "gamma": float(gamma), "eval_dqn": float(np.mean(greedy)), "eval_random": float(np.mean(rand)),
        "obs_dim": int(obs_dim), "n_actions": int(n_actions),  # numpy ints are not JSON serializable
    })
    print(f"exported → {os.path.abspath(out)}  (arena: --brain {out})")
    env.close()


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--episodes", type=int, default=25)
    p.add_argument("--steps", type=int, default=60)
    p.add_argument("--eval", type=int, default=3)
    p.add_argument("--seed", type=int, default=7)
    p.add_argument("--out", type=str, default=None, help="export path (default results/dqn.json)")
    args = p.parse_args()
    run(args.episodes, args.steps, args.eval, seed=args.seed, out_path=args.out)
