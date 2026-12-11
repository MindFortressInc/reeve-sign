-- CreateEnum
CREATE TYPE "RecipientDeliveryChannel" AS ENUM ('EMAIL', 'SMS', 'SLACK', 'LINK');

-- AlterTable
ALTER TABLE "Recipient" ADD COLUMN     "deliveryChannel" "RecipientDeliveryChannel",
ADD COLUMN     "deliveryDestination" VARCHAR(255);
