"""Gymnasium environment for WorldWar (step 3 of the arena build).

Wraps the TypeScript bridge (agents/bridge.ts) in the standard RL interface,
so any Gymnasium-compatible library (Stable-Baselines3, CleanRL, plain
PyTorch) can train on the game:

    env = WorldWarEnv()
    obs, info = env.reset()
    obs, reward, terminated, truncated, info = env.step(action)

Seat 0 is the learner; opponents are scripted policies inside the bridge.
Observation: Box(0,1,(24,)) — see policy.ts encodeObs().
Actions: Discrete(16) macro menu — see policy.ts MACROS.
"""
import json
import os
import subprocess

import gymnasium as gym
import numpy as np

SERVER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))

# Dims come from the bridge at reset() — these are only initial defaults.
OBS_DIM = 32
N_ACTIONS = 22


class WorldWarEnv(gym.Env):
    metadata = {"render_modes": []}

    def __init__(self, opponents="persona:farmer,persona:trader,goals:ladder",
                 steps=60, epoch_ms=350, speed=20000):
        self.observation_space = gym.spaces.Box(0.0, 1.0, shape=(OBS_DIM,), dtype=np.float32)
        self.action_space = gym.spaces.Discrete(N_ACTIONS)
        self._proc = subprocess.Popen(
            ["npx", "tsx", "agents/bridge.ts",
             "--opponents", opponents, "--steps", str(steps),
             "--epoch", str(epoch_ms), "--speed", str(speed)],
            cwd=SERVER_DIR, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, bufsize=1,
        )

    def _rpc(self, msg):
        self._proc.stdin.write(json.dumps(msg) + "\n")
        self._proc.stdin.flush()
        line = self._proc.stdout.readline()
        if not line:
            raise RuntimeError("bridge died")
        res = json.loads(line)
        if "error" in res:
            raise RuntimeError(res["error"])
        return res

    def reset(self, *, seed=None, options=None):
        super().reset(seed=seed)
        res = self._rpc({"cmd": "reset"})
        # Adopt the bridge's authoritative dims (keeps Python in sync with TS).
        n, d = res.get("n_actions"), res.get("obs_dim")
        if n and self.action_space.n != n:
            self.action_space = gym.spaces.Discrete(n)
        if d and self.observation_space.shape[0] != d:
            self.observation_space = gym.spaces.Box(0.0, 1.0, shape=(d,), dtype=np.float32)
        info = {"action_mask": np.array(res.get("mask", [True] * self.action_space.n), dtype=bool)}
        return np.array(res["obs"], dtype=np.float32), info

    def step(self, action):
        res = self._rpc({"cmd": "step", "action": int(action)})
        obs = np.array(res["obs"], dtype=np.float32)
        info = {
            "action_mask": np.array(res.get("mask", [True] * self.action_space.n), dtype=bool),
            # True when the server rejected the action (distinct from a no-op).
            "rejected": bool(res.get("rejected", False)),
        }
        return obs, float(res["reward"]), bool(res["done"]), False, info

    def close(self):
        try:
            self._rpc({"cmd": "close"})
        except Exception:
            pass
        self._proc.terminate()
