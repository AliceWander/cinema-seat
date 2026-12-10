-- CreateEnum
CREATE TYPE "SeatStatus" AS ENUM ('available', 'locked', 'sold');

-- CreateTable
CREATE TABLE "show" (
    "id" SERIAL NOT NULL,
    "title" TEXT NOT NULL,
    "screen" TEXT NOT NULL,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "show_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "seat" (
    "id" SERIAL NOT NULL,
    "show_id" INTEGER NOT NULL,
    "row_label" TEXT NOT NULL,
    "col_label" TEXT NOT NULL,
    "status" "SeatStatus" NOT NULL DEFAULT 'available',

    CONSTRAINT "seat_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "seat_show_id_status_idx" ON "seat"("show_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "seat_show_id_row_label_col_label_key" ON "seat"("show_id", "row_label", "col_label");

-- AddForeignKey
ALTER TABLE "seat" ADD CONSTRAINT "seat_show_id_fkey" FOREIGN KEY ("show_id") REFERENCES "show"("id") ON DELETE CASCADE ON UPDATE CASCADE;
