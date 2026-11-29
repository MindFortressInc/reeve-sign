import { FieldType } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { getFieldSignedEventData } from './field-signed-event';

describe('getFieldSignedEventData (DEV-20648)', () => {
  it('flags a drawn signature as base64 and keeps the value serialized', () => {
    const value = 'data:image/png;base64,iVBORw0KGgo=';

    expect(getFieldSignedEventData(1, { type: FieldType.SIGNATURE, value })).toEqual({
      fieldId: 1,
      value: JSON.stringify(value),
      isBase64: true,
    });
  });

  it('does not flag a typed signature as base64', () => {
    expect(getFieldSignedEventData(1, { type: FieldType.SIGNATURE, value: 'Jane Doe' })).toEqual({
      fieldId: 1,
      value: '"Jane Doe"',
      isBase64: false,
    });
  });

  it('keeps the first radio option, whose value is 0', () => {
    expect(getFieldSignedEventData(1, { type: FieldType.RADIO, value: 0 })).toEqual({
      fieldId: 1,
      value: '0',
      isBase64: false,
    });
  });

  it('serializes values that are not strings', () => {
    expect(getFieldSignedEventData(1, { type: FieldType.CHECKBOX, value: [0, 2] })).toEqual({
      fieldId: 1,
      value: '[0,2]',
      isBase64: false,
    });
  });

  it('omits a null value', () => {
    expect(getFieldSignedEventData(1, { type: FieldType.RADIO, value: null })).toEqual({
      fieldId: 1,
      value: undefined,
      isBase64: undefined,
    });
  });
});
