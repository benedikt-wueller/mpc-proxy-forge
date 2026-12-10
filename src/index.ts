import { runMainMenu } from './menus/mainMenu.js';
import chalk from "chalk";
import { startWebServer } from "./web/server.js";

async function bootstrap() {
    const args = process.argv.slice(2);
    if (args.includes('--web') || args.includes('web')) {
        const portArg = args.find(arg => arg.startsWith('--port='));
        const port = portArg ? parseInt(portArg.split('=')[1]!, 10) : undefined;
        await startWebServer(port, !args.includes('--no-open'));
        return;
    }

    await runMainMenu();
}

bootstrap().catch((err) => {
    console.error('\n' + chalk.red('A critical runtime error occurred:'), err);
    process.exit(1);
});
