import "tsx"

const { main } = await import("./mock/main.ts")
process.exit(await main())
