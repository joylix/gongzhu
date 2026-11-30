/**
 * policy-pack 文件读取与命令行公共工具。
 *
 * Arena / Gate 共用，避免两套 JSON 解析与版本获取逻辑漂移。
 */

import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeLightRule } from '../rules/lightRuleConfig';
import type { PlayParams } from '../core/playParams';
import { normalizeCalibratorSet } from '../core/probabilityCalibration';
import { createPolicyPack, type PolicyPack } from './engine';

export function currentGitSha(): string {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

/**
 * 从 JSON 文件读取策略包；缺省路径返回默认策略包。
 *
 * 支持三种输入：
 * - 完整 policy-pack：{ id, lightRule, playParams, calibrators }
 * - 简化策略包：{ id, playWeights, playMode }
 * - 完整亮牌规则 JSON（含 meta / module_a）
 */
export function loadPolicyPackFile(
  path: string | undefined,
  fallbackId: string,
): PolicyPack {
  if (!path) return createPolicyPack({ id: fallbackId });
  const raw = JSON.parse(readFileSync(resolve(path), 'utf8')) as Record<string, unknown>;
  const lightRuleRaw =
    raw.lightRule ?? (raw.meta && raw.module_a ? raw : undefined);
  return createPolicyPack({
    id: typeof raw.id === 'string' ? raw.id : fallbackId,
    lightRule: lightRuleRaw ? normalizeLightRule(lightRuleRaw) : undefined,
    playWeights:
      raw.playWeights && typeof raw.playWeights === 'object'
        ? (raw.playWeights as Record<string, number>)
        : undefined,
    playMode:
      raw.playMode && typeof raw.playMode === 'object'
        ? (raw.playMode as Record<string, number>)
        : undefined,
    playParams:
      raw.playParams && typeof raw.playParams === 'object'
        ? (raw.playParams as Partial<PlayParams>)
        : undefined,
    calibrators:
      raw.calibrators || raw.targets || raw.version === 'calibrator-v1'
        ? normalizeCalibratorSet(raw.calibrators ?? raw)
        : undefined,
  });
}
