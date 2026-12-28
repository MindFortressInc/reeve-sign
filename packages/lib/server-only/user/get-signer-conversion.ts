import { querySignerConversionMonthly } from '@documenso/prisma/signer-conversion';
import { DateTime } from 'luxon';

export const getSignerConversionMonthly = async () => {
  const result = await querySignerConversionMonthly();

  return result.map((row) => ({
    month: DateTime.fromJSDate(row.month).toFormat('yyyy-MM'),
    count: Number(row.count),
    cume_count: Number(row.cume_count),
  }));
};

export type GetSignerConversionMonthlyResult = Awaited<ReturnType<typeof getSignerConversionMonthly>>;
