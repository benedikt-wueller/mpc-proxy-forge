import http from "node:http";
import { spawn } from "node:child_process";
import * as os from "node:os";
import path from "node:path";
import type { Listr } from "listr2";
import {
    DefaultOrder,
    deleteOrder,
    loadOrders,
    type Order,
    saveOrder
} from "../config/orderConfigManager.js";
import {
    DefaultProfile,
    deleteProcessingProfile,
    loadProcessingProfiles,
    type ProcessingProfile,
    saveProcessingProfile
} from "../config/processingProfileManager.js";
import { CARD_STOCK_FOIL_POSSIBLE, CARD_STOCKS } from "../output/mpcAutofill.js";
import { executeOrder, getOrderDirectory, prepareOrder, type ProcessingResult } from "../pipeline/orderProcessing.js";
import { downloadUpscaylBinary, downloadUpscaylModels, getUpscaylModels } from "../pipeline/upscayl.js";
import { exists } from "../utils/fs.js";
import { readFile } from "node:fs/promises";

interface TaskSnapshot {
    title: string;
    state: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
    subtasks: TaskSnapshot[];
}

interface Job {
    orderName: string;
    status: 'running' | 'waiting' | 'done' | 'failed';
    stages: Listr<any, any, any>[];
    prompt?: { title: string, items: string[], hint: string } | undefined;
    answer?: ((proceed: boolean) => void) | undefined;
    result?: ProcessingResult;
    startedAt: number;
}

let currentJob: Job | undefined;

const NAME_PATTERN = /^[\w\- .()]+$/;

class HttpError extends Error {
    constructor(public status: number, message: string) {
        super(message);
    }
}

export async function startWebServer(port: number = 4170, openBrowser: boolean = true) {
    const server = http.createServer((req, res) => {
        handle(req, res, port).catch(err => {
            const status = err instanceof HttpError ? err.status : 500;
            sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
        });
    });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        // Bind to loopback only: the UI is meant for this machine.
        server.listen(port, '127.0.0.1', () => resolve());
    });

    const url = `http://localhost:${port}`;
    console.log(`MPC Proxy Forge is running at ${url}`);
    console.log('Keep this window open while using the browser UI. Press Ctrl+C to stop.');

    if (openBrowser) openUrl(url);
    return server;
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, port: number) {
    // Guard against DNS rebinding and cross-site requests from other web pages.
    const allowedHosts = [`localhost:${port}`, `127.0.0.1:${port}`];
    if (!allowedHosts.includes(req.headers.host ?? '')) throw new HttpError(403, 'Forbidden host');
    const origin = req.headers.origin;
    if (origin && !allowedHosts.some(h => origin === `http://${h}`)) throw new HttpError(403, 'Forbidden origin');

    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    const method = req.method ?? 'GET';
    const route = `${method} ${url.pathname}`;

    if (method !== 'GET' && !(req.headers['content-type'] ?? '').startsWith('application/json')) {
        throw new HttpError(415, 'Expected JSON');
    }

    if (route === 'GET /' || route === 'GET /index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(await readFile(new URL('./public/index.html', import.meta.url)));
        return;
    }

    if (route === 'GET /api/meta') {
        return sendJson(res, 200, {
            cardStocks: CARD_STOCKS,
            foilPossible: CARD_STOCK_FOIL_POSSIBLE,
            defaultProfile: DefaultProfile,
            defaultOrder: { ...DefaultOrder, name: `order_${new Date().toISOString().replaceAll(':', '-').split('.')[0]}` },
            binaryFileName: os.platform() === 'win32' ? 'upscayl-bin.exe' : 'upscayl-bin',
            cwd: process.cwd()
        });
    }

    if (route === 'GET /api/profiles') return sendJson(res, 200, await loadProcessingProfiles());

    if (route === 'POST /api/profiles') {
        const body = await readJson(req) as { profile: ProcessingProfile, previousName?: string };
        const profile = validateProfile(body.profile);
        const profiles = await loadProcessingProfiles();
        if (body.previousName !== profile.name && profiles.some(p => p.name === profile.name)) {
            throw new HttpError(409, 'A profile with this name already exists');
        }
        await saveProcessingProfile(profile);
        const previous = profiles.find(p => p.name === body.previousName);
        if (previous && previous.name !== profile.name) await deleteProcessingProfile(previous);
        return sendJson(res, 200, profile);
    }

    if (route === 'DELETE /api/profiles') {
        const { name } = await readJson(req) as { name: string };
        const profile = (await loadProcessingProfiles()).find(p => p.name === name);
        if (!profile) throw new HttpError(404, 'Profile not found');
        await deleteProcessingProfile(profile);
        return sendJson(res, 200, { ok: true });
    }

    if (route === 'POST /api/upscayl/models') {
        const { modelsDirectory } = await readJson(req) as { modelsDirectory: string };
        if (!modelsDirectory || !await exists(modelsDirectory)) return sendJson(res, 200, []);
        return sendJson(res, 200, await getUpscaylModels(modelsDirectory));
    }

    if (route === 'POST /api/upscayl/install') {
        const { binaryFile, modelsDirectory } = await readJson(req) as { binaryFile: string, modelsDirectory: string };
        if (!binaryFile || !modelsDirectory) throw new HttpError(400, 'Binary path and models directory are required');
        await Promise.all([downloadUpscaylBinary(binaryFile), downloadUpscaylModels(modelsDirectory)]);
        return sendJson(res, 200, await getUpscaylModels(modelsDirectory));
    }

    if (route === 'GET /api/orders') return sendJson(res, 200, await loadOrders());

    if (route === 'POST /api/orders') {
        const body = await readJson(req) as { order: Order, previousName?: string };
        const orders = await loadOrders();
        if (body.previousName !== body.order?.name && orders.some(o => o.name === body.order?.name)) {
            throw new HttpError(409, 'An order with this name already exists');
        }
        const previous = orders.find(o => o.name === body.previousName);
        const order = await validateOrder(body.order, previous);
        await saveOrder(order);
        if (previous && previous.name !== order.name) await deleteOrder(previous);
        return sendJson(res, 200, order);
    }

    if (route === 'DELETE /api/orders') {
        const { name } = await readJson(req) as { name: string };
        const order = (await loadOrders()).find(o => o.name === name);
        if (!order) throw new HttpError(404, 'Order not found');
        if (isJobActive() && currentJob?.orderName === name) throw new HttpError(409, 'This order is currently processing');
        await deleteOrder(order);
        return sendJson(res, 200, { ok: true });
    }

    if (route === 'POST /api/process') {
        const { name, startOver } = await readJson(req) as { name: string, startOver?: boolean };
        if (isJobActive()) throw new HttpError(409, 'Another order is already processing');
        const order = (await loadOrders()).find(o => o.name === name);
        if (!order) throw new HttpError(404, 'Order not found');
        if (order.decks.length === 0) throw new HttpError(400, 'The order has no decks');
        // Use the latest version of the profile, so profile edits apply to existing orders.
        const latestProfile = (await loadProcessingProfiles()).find(p => p.name === order.profile.name);
        if (latestProfile) order.profile = latestProfile;
        startJob(order, !!startOver);
        return sendJson(res, 200, { ok: true });
    }

    if (route === 'GET /api/job') return sendJson(res, 200, snapshotJob());

    if (route === 'POST /api/job/answer') {
        const { proceed } = await readJson(req) as { proceed: boolean };
        if (!currentJob?.answer) throw new HttpError(409, 'No question pending');
        currentJob.answer(!!proceed);
        return sendJson(res, 200, { ok: true });
    }

    if (route === 'POST /api/open-folder') {
        const { name } = await readJson(req) as { name: string };
        const order = (await loadOrders()).find(o => o.name === name);
        if (!order) throw new HttpError(404, 'Order not found');
        const dir = path.resolve(getOrderDirectory(order));
        if (!await exists(dir)) throw new HttpError(404, 'Output folder does not exist yet');
        openPath(dir);
        return sendJson(res, 200, { ok: true });
    }

    throw new HttpError(404, 'Not found');
}

function isJobActive() {
    return currentJob?.status === 'running' || currentJob?.status === 'waiting';
}

function startJob(order: Order, startOver: boolean) {
    const job: Job = { orderName: order.name, status: 'running', stages: [], startedAt: Date.now() };
    currentJob = job;

    (async () => {
        await prepareOrder(order, startOver);
        job.result = await executeOrder(order, {
            silent: true,
            onTasks: tasks => job.stages.push(tasks),
            confirmWarning: (title, items, hint) => new Promise<boolean>(resolve => {
                job.prompt = { title, items, hint };
                job.status = 'waiting';
                job.answer = proceed => {
                    job.prompt = undefined;
                    job.answer = undefined;
                    job.status = 'running';
                    resolve(proceed);
                };
            })
        });
        job.status = job.result.success ? 'done' : 'failed';
    })().catch(err => {
        job.result = { success: false, outputDirectory: '', error: err instanceof Error ? err.message : String(err) };
        job.status = 'failed';
    });
}

function snapshotJob() {
    if (!currentJob) return null;
    const { orderName, status, prompt, result, startedAt } = currentJob;
    return {
        orderName, status, prompt, result, startedAt,
        tasks: currentJob.stages.flatMap(stage => stage.tasks.map(snapshotTask))
    };
}

function snapshotTask(task: any): TaskSnapshot {
    let state: TaskSnapshot['state'] = 'pending';
    if (task.hasFailed()) state = 'failed';
    else if (task.isSkipped()) state = 'skipped';
    else if (task.isCompleted()) state = 'done';
    else if (task.isStarted()) state = 'running';

    return {
        title: stripAnsi(String(task.title ?? '')),
        state,
        subtasks: (task.subtasks ?? []).map(snapshotTask)
    };
}

function stripAnsi(text: string) {
    return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function validateName(name: unknown, what: string): string {
    if (typeof name !== 'string' || !NAME_PATTERN.test(name.trim()) || name.includes('..')) {
        throw new HttpError(400, `${what} name may only contain letters, numbers, spaces, dots, dashes, underscores and parentheses`);
    }
    return name.trim();
}

function validateNumber(value: unknown, name: string, min?: number, max?: number) {
    const num = typeof value === 'number' ? value : parseFloat(String(value));
    if (isNaN(num)) throw new HttpError(400, `${name} must be a number`);
    if (min !== undefined && num < min) throw new HttpError(400, `${name} must be at least ${min}`);
    if (max !== undefined && num > max) throw new HttpError(400, `${name} must be at most ${max}`);
    return num;
}

function validateProfile(input: ProcessingProfile): ProcessingProfile {
    if (!input) throw new HttpError(400, 'Missing profile');
    const pp = { ...DefaultProfile.postProcessing, ...input.postProcessing };
    const layout = { ...DefaultProfile.pdfLayout, ...input.pdfLayout };
    const upscaling = { ...DefaultProfile.upscaling, ...input.upscaling };

    if (upscaling.enabled && (!upscaling.binaryFile || !upscaling.modelsDirectory || !upscaling.model)) {
        throw new HttpError(400, 'Upscaling needs a binary path, a models directory and a model');
    }

    return {
        name: validateName(input.name, 'Profile'),
        outputDirectory: String(input.outputDirectory || DefaultProfile.outputDirectory),
        playwrightChannel: input.playwrightChannel || DefaultProfile.playwrightChannel,
        upscaling,
        pdfLayout: {
            marginLeft: validateNumber(layout.marginLeft, 'Margin left'),
            marginTop: validateNumber(layout.marginTop, 'Margin top'),
            printWidth: validateNumber(layout.printWidth, 'Print width', 1),
            printHeight: validateNumber(layout.printHeight, 'Print height', 1)
        },
        postProcessing: {
            dpi: validateNumber(pp.dpi, 'DPI', 1),
            cardWidth: validateNumber(pp.cardWidth, 'Card width', 0.1),
            bleedWidth: validateNumber(pp.bleedWidth, 'Bleed width', 0),
            cornerRadius: validateNumber(pp.cornerRadius, 'Corner radius', 0, 1),
            borderCrop: validateNumber(pp.borderCrop, 'Border crop', 0, 0.5),
            copyrightBehavior: ['keep', 'blur', 'proxy'].includes(pp.copyrightBehavior) ? pp.copyrightBehavior : 'proxy',
            blurStrength: validateNumber(pp.blurStrength, 'Blur strength', 0)
        }
    };
}

async function validateOrder(input: Order, previous?: Order): Promise<Order> {
    if (!input) throw new HttpError(400, 'Missing order');
    const name = validateName(input.name, 'Order');

    const profileName = typeof input.profile === 'string' ? input.profile : input.profile?.name;
    const profile = (await loadProcessingProfiles()).find(p => p.name === profileName);
    if (!profile) throw new HttpError(400, 'Select a processing profile');

    const decks = (input.decks ?? []).map((deck, i) => {
        const url = normalizeMoxfieldUrl(deck.url);
        if (!url) throw new HttpError(400, `Deck #${i + 1}: please enter a valid Moxfield deck URL`);
        if (!deck.data?.length) throw new HttpError(400, `Deck #${i + 1}: select at least one board to include`);
        return { url, data: deck.data };
    });

    if (decks.length === 0) throw new HttpError(400, 'Add at least one Moxfield deck');

    const outputMode = input.outputMode === 'pdf' ? 'pdf' : 'mpc';
    const cardStock = CARD_STOCKS.includes(input.cardStock) ? input.cardStock : DefaultOrder.cardStock;

    const order: Order = {
        ...DefaultOrder,
        name,
        profile,
        outputMode,
        cardStock,
        foil: outputMode === 'mpc' && CARD_STOCK_FOIL_POSSIBLE[cardStock] && !!input.foil,
        cardBack: String(input.cardBack || DefaultOrder.cardBack),
        pagesPerPdf: Math.round(validateNumber(input.pagesPerPdf, 'Pages per PDF', 1)),
        decks,
        // Keep processing progress so an edited order can still be resumed.
        states: previous?.states ?? []
    };

    if (outputMode === 'pdf' && input.pdfLayoutOverride) {
        order.pdfLayoutOverride = {
            marginLeft: validateNumber(input.pdfLayoutOverride.marginLeft, 'Margin left'),
            marginTop: validateNumber(input.pdfLayoutOverride.marginTop, 'Margin top'),
            printWidth: validateNumber(input.pdfLayoutOverride.printWidth, 'Print width', 1),
            printHeight: validateNumber(input.pdfLayoutOverride.printHeight, 'Print height', 1)
        };
    }

    return order;
}

function normalizeMoxfieldUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    try {
        const url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
        const host = url.host.replace(/^www\./, '');
        const match = url.pathname.match(/^\/decks\/([^/]+)/);
        if (host === 'moxfield.com' && match) return `https://moxfield.com/decks/${match[1]}`;
    } catch (_) {
        // Nothing to do.
    }
    return undefined;
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new HttpError(413, 'Request too large');
        chunks.push(chunk);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
    } catch {
        throw new HttpError(400, 'Invalid JSON');
    }
}

function sendJson(res: http.ServerResponse, status: number, data: unknown) {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
}

function openUrl(url: string) {
    openPath(url);
}

function openPath(target: string) {
    const platform = os.platform();
    const [command, args] = platform === 'win32'
        ? ['explorer.exe', [target]]
        : platform === 'darwin' ? ['open', [target]] : ['xdg-open', [target]];

    try {
        spawn(command, args, { detached: true, stdio: 'ignore' }).on('error', () => {
            // Ignore: the user can still open the URL/path manually.
        }).unref();
    } catch {
        // Ignore: the user can still open the URL/path manually.
    }
}
