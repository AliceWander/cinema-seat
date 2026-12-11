/**
 * 错误码契约测试。后端 `src/shared/errors.ts` 的 `ErrorCodes` 是唯一来源，
 * `web/src/api.ts` 的 `API_ERROR_CODES` 是手抄副本（web 不 import src/，维持既有分层）。
 * 这里把副本钉在来源上：任一侧增删错误码都会让本文件失败，而不是等到线上把 409 当未知错误。
 */
import { describe, expect, it } from 'vitest';
import { ErrorCodes } from '../src/shared/errors';
import { API_ERROR_CODES } from '../web/src/api';

describe('API 错误码契约（后端 ErrorCodes ↔ web API_ERROR_CODES）', () => {
  it('键集双向相等', () => {
    expect(Object.keys(API_ERROR_CODES).sort()).toEqual(Object.keys(ErrorCodes).sort());
  });

  it('同名键的值也相等（杜绝 SEAT_NOT_AVAILABLE 拼成别的字符串）', () => {
    for (const code of Object.keys(ErrorCodes) as (keyof typeof ErrorCodes)[]) {
      expect(API_ERROR_CODES[code]).toBe(ErrorCodes[code]);
    }
  });
});
