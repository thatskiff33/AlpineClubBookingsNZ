- **Checking the code's types needs far less memory** (ALP-1209). For
  developers only: every database client is now built with its options type
  written out, as `new PrismaClient<Prisma.PrismaClientOptions>({ … })`, and a
  test refuses one that is not. Nothing changes when the app runs, and there is
  nothing to do after upgrading.
