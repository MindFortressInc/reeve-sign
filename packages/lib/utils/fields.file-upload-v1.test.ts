import { FieldType } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { AppError, AppErrorCode } from '../errors/app-error';
import { assertFieldTypeSupportedByEnvelope } from './fields';

describe('assertFieldTypeSupportedByEnvelope', () => {
  it('rejects FILE_UPLOAD on a V1 envelope with a 400', () => {
    let error: unknown;

    try {
      assertFieldTypeSupportedByEnvelope(FieldType.FILE_UPLOAD, 1);
    } catch (err) {
      error = err;
    }

    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(AppErrorCode.INVALID_REQUEST);
    expect((error as AppError).message).toMatch(/FILE_UPLOAD.*V2 envelope/);
  });

  it('allows FILE_UPLOAD on a V2 envelope', () => {
    expect(() => assertFieldTypeSupportedByEnvelope(FieldType.FILE_UPLOAD, 2)).not.toThrow();
  });

  it('allows other field types on a V1 envelope', () => {
    expect(() => assertFieldTypeSupportedByEnvelope(FieldType.SIGNATURE, 1)).not.toThrow();
  });
});
