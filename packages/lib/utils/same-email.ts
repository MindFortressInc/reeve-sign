/**
 * DEV-23504: a signer may have no email, and an account's email could be blank too.
 * A blank email never says who someone is, so never match a person on one.
 */
export const isBlankEmail = (email: string | null | undefined) => !email?.trim();

/**
 * Whether two emails belong to the same person, for example a recipient and an account.
 */
export const isSameEmail = (a: string | null | undefined, b: string | null | undefined) => !isBlankEmail(a) && a === b;
