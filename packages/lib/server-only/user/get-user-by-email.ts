import { prisma } from '@documenso/prisma';

import { AppError, AppErrorCode } from '../../errors/app-error';
import { isBlankEmail } from '../../utils/same-email';

export interface GetUserByEmailOptions {
  email: string;
}

export const getUserByEmail = async ({ email }: GetUserByEmailOptions) => {
  if (isBlankEmail(email)) {
    throw new AppError(AppErrorCode.NOT_FOUND, { message: 'User not found' });
  }

  return await prisma.user.findFirstOrThrow({
    where: {
      email: email.toLowerCase(),
    },
  });
};
