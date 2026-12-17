import { app, action, core } from "photoshop";
import { storage } from "uxp";

const DEBUG_BUILD = "read-guides-export-format-quality-v11";
const MAX_CUSTOM_SEGMENTS_PER_AXIS = 500;

function log(message, detail) {
    if (typeof console === "undefined" || typeof console.log !== "function") {
        return;
    }

    if (detail === undefined) {
        console.log(`[Tailoring] ${message}`);
    } else {
        console.log(`[Tailoring] ${message}`, detail);
    }
}

function warn(message, detail) {
    if (typeof console === "undefined") {
        return;
    }

    const logger = typeof console.warn === "function" ? console.warn : console.log;
    if (detail === undefined) {
        logger(`[Tailoring] ${message}`);
    } else {
        logger(`[Tailoring] ${message}`, detail);
    }
}

function getNumber(value) {
    if (typeof value === "number") {
        return value;
    }
    if (value && typeof value === "object") {
        if (typeof value.value === "number") {
            return value.value;
        }
        if (typeof value._value === "number") {
            return value._value;
        }
    }

    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : NaN;
}

function getDocumentDimension(document, key) {
    const value = getNumber(document && document[key]);
    if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`无法读取文档${key === "width" ? "宽度" : "高度"}`);
    }
    return value;
}

function getEnumValue(value) {
    if (value && typeof value === "object") {
        return value._value ?? value.value ?? value;
    }
    return value;
}

function getGuideDirection(guide) {
    const rawDirection = getEnumValue(guide.direction ?? guide.orientation ?? guide.$Ornt);
    const text = String(rawDirection || "").toLowerCase();

    if (text.includes("horizontal")) {
        return "horizontal";
    }
    if (text.includes("vertical")) {
        return "vertical";
    }

    return "";
}

function getGuidePosition(guide) {
    return getNumber(guide.coordinate ?? guide.position ?? guide.location ?? guide.$Pstn);
}

function toArray(value) {
    if (!value) {
        return [];
    }
    if (Array.isArray(value)) {
        return value;
    }
    if (Array.isArray(value._value)) {
        return value._value;
    }
    if (Array.isArray(value.list)) {
        return value.list;
    }
    if (typeof value[Symbol.iterator] === "function") {
        return Array.from(value);
    }
    if (Number.isInteger(value.length)) {
        const result = [];
        for (let index = 0; index < value.length; index += 1) {
            result.push(value[index]);
        }
        return result;
    }

    return [];
}

function normalizeGuide(guide, source, index) {
    const direction = getGuideDirection(guide);
    const position = getGuidePosition(guide);

    return {
        source,
        index,
        direction,
        position,
        raw: guide,
    };
}

function collectGuides(rawGuides, source) {
    const guides = toArray(rawGuides)
        .map((guide, index) => normalizeGuide(guide, source, index + 1))
        .filter(guide => guide.direction && Number.isFinite(guide.position));

    log(`collect guides from ${source}`, {
        rawCount: toArray(rawGuides).length,
        guides,
    });

    return guides;
}

function uniqueSortedPositions(values, min, max) {
    const result = [min];
    const sorted = values
        .filter(value => Number.isFinite(value))
        .map(value => Math.max(min, Math.min(max, value)))
        .filter(value => value > min && value < max)
        .sort((left, right) => left - right);

    for (const value of sorted) {
        if (Math.abs(value - result[result.length - 1]) > 0.5) {
            result.push(value);
        }
    }

    result.push(max);
    return result;
}

function buildSlicesFromPositions(xPositions, yPositions) {
    const slices = [];

    for (let row = 0; row < yPositions.length - 1; row += 1) {
        for (let column = 0; column < xPositions.length - 1; column += 1) {
            const left = xPositions[column];
            const top = yPositions[row];
            const right = xPositions[column + 1];
            const bottom = yPositions[row + 1];

            if (right - left > 0.5 && bottom - top > 0.5) {
                slices.push({ left, top, right, bottom, row, column });
            }
        }
    }

    return slices;
}

function buildSlices(document, guideResult) {
    const width = getDocumentDimension(document, "width");
    const height = getDocumentDimension(document, "height");
    const xPositions = uniqueSortedPositions(guideResult.verticalGuides, 0, width);
    const yPositions = uniqueSortedPositions(guideResult.horizontalGuides, 0, height);
    const slices = buildSlicesFromPositions(xPositions, yPositions);

    log("slices built", { count: slices.length });
    return slices;
}

function normalizeDivisionUnit(value) {
    const text = String(value || "").toLowerCase();
    if (text === "pixels" || text === "pixel" || text === "px") {
        return "pixels";
    }
    if (text === "percent" || text === "percentage" || text === "%") {
        return "percent";
    }
    return "equal";
}

function normalizeDivisionValue(value, fieldName, unit) {
    const number = Number(String(value || "").trim());
    if (!Number.isFinite(number) || number <= 0) {
        throw new Error(`${fieldName}必须是大于 0 的数字`);
    }

    if (unit === "equal" && !Number.isInteger(number)) {
        throw new Error(`${fieldName}选择等分量时必须是整数`);
    }

    if (unit === "percent" && number > 100) {
        throw new Error(`${fieldName}选择百分比时不能超过 100`);
    }

    if (unit === "equal" && number > MAX_CUSTOM_SEGMENTS_PER_AXIS) {
        throw new Error(`${fieldName}等分数量不能超过 ${MAX_CUSTOM_SEGMENTS_PER_AXIS}`);
    }

    return number;
}

function buildStepPositions(max, step) {
    const segmentCount = Math.ceil(max / step);
    if (segmentCount > MAX_CUSTOM_SEGMENTS_PER_AXIS) {
        throw new Error(`单个方向最多支持 ${MAX_CUSTOM_SEGMENTS_PER_AXIS} 个切片`);
    }

    const positions = [0];

    for (let position = step; position < max; position += step) {
        if (position > 0 && max - position > 0.5) {
            positions.push(position);
        }
    }

    positions.push(max);
    return uniqueSortedPositions(positions, 0, max);
}

function buildEqualPositions(max, parts) {
    const positions = [];

    for (let index = 0; index <= parts; index += 1) {
        positions.push((max * index) / parts);
    }

    return uniqueSortedPositions(positions, 0, max);
}

function buildCustomPositions(max, rawValue, rawUnit, fieldName) {
    const unit = normalizeDivisionUnit(rawUnit);
    const value = normalizeDivisionValue(rawValue, fieldName, unit);

    if (unit === "pixels") {
        return buildStepPositions(max, value);
    }
    if (unit === "percent") {
        return buildStepPositions(max, (max * value) / 100);
    }

    return buildEqualPositions(max, value);
}

function buildCustomSlices(document, options) {
    const width = getDocumentDimension(document, "width");
    const height = getDocumentDimension(document, "height");
    const xPositions = buildCustomPositions(width, options.horizontalSize, options.horizontalUnit, "水平划分");
    const yPositions = buildCustomPositions(height, options.verticalSize, options.verticalUnit, "垂直划分");
    const slices = buildSlicesFromPositions(xPositions, yPositions);

    log("custom slices built", { count: slices.length });
    return slices;
}

function getDocumentTarget(document) {
    if (document && Number.isFinite(document.id)) {
        return [{ _ref: "document", _id: document.id }];
    }

    return [{ _ref: "document", _enum: "ordinal", _value: "targetEnum" }];
}

function getDocumentTargetWithApplication(document) {
    return [...getDocumentTarget(document), { _ref: "application" }];
}

async function batchPlayGet(descriptor) {
    const results = await action.batchPlay([descriptor], {
        synchronousExecution: true,
    });
    const result = results && results[0];

    if (result && result._obj === "error") {
        throw Object.assign(new Error(result.message || `batchPlay result ${result.result}`), { number: result.result });
    }

    return result;
}

async function readDocumentDescriptorGuides(document) {
    const descriptors = [
        {
            _obj: "get",
            _target: getDocumentTarget(document),
            _options: { dialogOptions: "dontDisplay" },
        },
        {
            _obj: "get",
            _target: getDocumentTargetWithApplication(document),
            _options: { dialogOptions: "dontDisplay" },
        },
    ];

    for (const descriptor of descriptors) {
        try {
            log("read document descriptor", descriptor);
            const result = await batchPlayGet(descriptor);
            log("read document descriptor result", result);
            const guides = [
                ...collectGuides(result && result.guides, "document descriptor guides"),
                ...collectGuides(result && result.guide, "document descriptor guide"),
            ];

            if (guides.length > 0) {
                return guides;
            }
        } catch (error) {
            if (error?.number === -128) throw error;
            warn("read document descriptor failed", {
                descriptor,
                message: error && error.message,
            });
        }
    }

    return [];
}

async function readGuidesByIndex(document) {
    const guides = [];
    const targetVariants = [getDocumentTarget(document)];

    for (const targetDocument of targetVariants) {
        let guideCount = 0;

        for (let index = 1; index <= Math.max(guideCount, 1); index += 1) {
            const descriptor = {
                _obj: "get",
                _target: [{ _ref: "guide", _index: index }, ...targetDocument],
                _options: { dialogOptions: "dontDisplay" },
            };

            try {
                log("read guide by index descriptor", descriptor);
                const result = await batchPlayGet(descriptor);
                log("read guide by index result", { index, result });
                if (index === 1) {
                    guideCount = Number.isInteger(result && result.count) ? result.count : 1;
                    log("guide count discovered", { guideCount });
                }
                const guide = normalizeGuide(result, "guide index", index);
                if (!guide.direction || !Number.isFinite(guide.position)) {
                    throw new Error(`第 ${index} 条参考线的方向或位置无效`);
                }
                guides.push(guide);
            } catch (error) {
                if (error?.number === -128) throw error;
                if (guides.length > 0) {
                    throw new Error(`参考线读取不完整（${guides.length}/${guideCount}），已停止导出。\n${error.message}`);
                }
                log("stop reading guide by index", {
                    index,
                    count: guides.length,
                    message: error && error.message,
                    targetDocument,
                });
                break;
            }
        }

        if (guides.length > 0) {
            break;
        }
    }

    return guides;
}

function readDomGuides(document) {
    return collectGuides(document && document.guides, "document.guides");
}

function readDomGuidesByLength(document) {
    const guideCollection = document && document.guides;
    const length = guideCollection && Number.isInteger(guideCollection.length) ? guideCollection.length : 0;
    const rawGuides = [];

    log("read DOM guides by length", {
        length,
        collectionType: guideCollection && guideCollection.typename,
        constructorName: guideCollection && guideCollection.constructor && guideCollection.constructor.name,
        ownKeys: guideCollection ? Object.keys(guideCollection) : [],
        collection: guideCollection,
    });

    for (let index = 0; index < length; index += 1) {
        const guide = guideCollection[index];
        log("read DOM guide by index", { index, guide });
        rawGuides.push(guide);
    }

    return collectGuides(rawGuides, "document.guides length/index");
}

async function readGuidesWithoutModal(document) {
    const methods = [
        readDocumentDescriptorGuides,
        readDomGuidesByLength,
        readDomGuides,
    ];

    // 首个索引不可用时仍可尝试其他接口，已读到部分参考线后出错则停止。
    const indexed = await readGuidesByIndex(document);
    if (indexed.length) return indexed;

    for (const method of methods) {
        try {
            const guides = await method(document);
            if (guides.length > 0) {
                return guides;
            }
        } catch (error) {
            if (error?.number === -128) throw error;
            warn(`${method.name} failed`, {
                message: error && error.message,
                stack: error && error.stack,
            });
        }
    }

    return [];
}

export async function readReferenceLines() {
    if (!app.documents || app.documents.length === 0 || !app.activeDocument) {
        throw new Error("请先打开一个 Photoshop 文档");
    }

    const document = app.activeDocument;
    log("read reference lines start", {
        build: DEBUG_BUILD,
        documentId: document.id,
        documentName: document.title || document.name,
        width: document.width,
        height: document.height,
    });

    const guides = await readGuidesWithoutModal(document);

    const horizontalGuides = guides.filter(guide => guide.direction === "horizontal").map(guide => guide.position);
    const verticalGuides = guides.filter(guide => guide.direction === "vertical").map(guide => guide.position);

    const result = {
        count: guides.length,
        horizontalGuides,
        verticalGuides,
        guides,
    };

    log("read reference lines result", result);
    return result;
}

function normalizeFormat(value) {
    return String(value || "").toLowerCase() === "png" ? "png" : "jpg";
}

function normalizeMode(value) {
    return String(value || "").toLowerCase() === "guides" ? "guides" : "custom";
}

function normalizeQuality(value) {
    const quality = Number(value);
    if (!Number.isFinite(quality)) {
        return 10;
    }
    return Math.max(1, Math.min(12, Math.round(quality)));
}

function getSourceBaseName(document) {
   const rawName = (document && (document.title || document.name)) || "untitled";
   return String(rawName || "untitled").replace(/\.[^.\\/]+$/, "") || "untitled";
}

function normalizeNameTemplate(value, sourceName) {
   const template = String(value || "").trim();
   return template || sourceName || "untitled";
}

function sanitizeFileBaseName(value, fallback) {
   const text = String(value || "")
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
      .replace(/[. ]+$/g, "")
      .trim();

   return text || fallback || "tailoring";
}

function getAutoPadding(total) {
   return Math.max(1, String(Math.max(1, total)).length);
}

function padSequenceNumber(value, padding) {
   const numberText = String(Math.abs(value));
   const padded = padding > 0 ? numberText.padStart(padding, "0") : numberText;
   return value < 0 ? `-${padded}` : padded;
}

function parseSequenceToken(content) {
   const options = {};
   let hasSequenceStart = false;

   for (const rawPart of String(content || "").split(",")) {
      const match = rawPart.trim().match(/^(start|s|padding|p|increment|i)\s*=\s*(-?\d+)$/i);
      if (!match) {
         continue;
      }

      const key = match[1].toLowerCase();
      const value = Number(match[2]);

      if (key === "start" || key === "s") {
         options.start = value;
         hasSequenceStart = true;
      } else if (key === "padding" || key === "p") {
         options.padding = value;
      } else if (key === "increment" || key === "i") {
         options.increment = value;
      }
   }

   if (!hasSequenceStart) {
      return null;
   }

   return {
      start: Number.isFinite(options.start) ? options.start : 1,
      padding: Number.isFinite(options.padding) ? Math.max(0, options.padding) : 0,
      increment: Number.isFinite(options.increment) ? options.increment : 1,
   };
}

function renderNameTemplate(template, index, sourceName) {
   let hasSequence = false;
   const rendered = template.replace(/\{([^{}]+)\}/g, (matched, content) => {
      const trimmedContent = String(content || "").trim();

      if (trimmedContent.toLowerCase() === "name") {
         return sourceName;
      }

      const sequence = parseSequenceToken(trimmedContent);
      if (!sequence) {
         return matched;
      }

      hasSequence = true;
      const value = sequence.start + index * sequence.increment;
      return padSequenceNumber(value, sequence.padding);
   });

   return { rendered, hasSequence };
}

function formatExportName(index, format, context) {
   const sourceName = context.sourceName;
   const template = context.template;
   const total = context.total;
   const fallback = sourceName || "tailoring";
   const templateResult = renderNameTemplate(template, index, sourceName);
   const baseName = templateResult.hasSequence
      ? templateResult.rendered
      : `${templateResult.rendered}_${padSequenceNumber(index + 1, getAutoPadding(total))}`;
   const safeBaseName = sanitizeFileBaseName(baseName, fallback);

   return `${safeBaseName}.${format}`;
}

function checkCancelled(context) {
    if (context.isCancelled) {
        throw Object.assign(new Error("已取消导出"), { number: -128 });
    }
}

function assertActiveDocument(document) {
    if (!document || !Number.isFinite(document.id) || app.activeDocument?.id !== document.id) {
        throw new Error("活动文档已改变，已停止导出");
    }
}

async function enterExportModal(task) {
    // 目录选择器关闭时宿主可能仍处于模态状态。只重试尚未进入回调的冲突。
    let entered = false;
    for (let attempt = 0; ; attempt++) {
        try {
            return await core.executeAsModal(async context => {
                entered = true;
                await task(context);
            }, { commandName: "自定义导出" });
        } catch (error) {
            if (entered || error?.number !== 9 || attempt >= 2) throw error;
            await new Promise(resolve => setTimeout(resolve, 200));
        }
    }
}

async function withExportCopy(source, context, task) {
    assertActiveDocument(source);
    checkCancelled(context);
    const copy = await source.duplicate("NG_Export", true);
    if (!copy || !Number.isFinite(copy.id) || copy.id === source.id) {
        throw new Error("未能创建独立的导出副本");
    }

    const host = context.hostControl;
    log(`导出副本已创建，文档 ID ${copy.id}`);
    let autoClose = false;
    try {
        if (host.registerAutoCloseDocument) {
            await host.registerAutoCloseDocument(copy.id);
            autoClose = true;
        }
        await task(copy);
    } finally {
        // 取消后 Photoshop 可能拒绝新的 DOM 调用，优先交给宿主关闭副本。
        if (!autoClose) {
            await copy.closeWithoutSaving();
        }
    }
}

function buildPngSaveDescriptor(token) {
    return {
        _obj: "save",
        as: {
            _obj: "PNGFormat",
            method: { _enum: "PNGMethod", _value: "quick" },
            PNGInterlaceType: { _enum: "PNGInterlaceType", _value: "PNGInterlaceNone" },
            PNGFilter: { _enum: "PNGFilter", _value: "PNGFilterAdaptive" },
            compression: 6,
        },
        in: {
            _path: token,
            _kind: "local",
        },
        copy: true,
        lowerCase: true,
        saveStage: { _enum: "saveStageType", _value: "saveBegin" },
        _options: { dialogOptions: "dontDisplay" },
    };
}

function buildJpgSaveDescriptor(token, quality) {
    return {
        _obj: "save",
        as: {
            _obj: "JPEG",
            extendedQuality: normalizeQuality(quality),
            matteColor: { _enum: "matteColor", _value: "none" },
        },
        in: {
            _path: token,
            _kind: "local",
        },
        copy: true,
        lowerCase: true,
        saveStage: { _enum: "saveStageType", _value: "saveBegin" },
        _options: { dialogOptions: "dontDisplay" },
    };
}

async function saveSliceDocument(document, file, format, quality) {
    assertActiveDocument(document);
    if (format === "jpg" && typeof document.saveAs?.jpg === "function") {
        await document.saveAs.jpg(file, { quality }, true);
        return;
    }

    const token = await storage.localFileSystem.createSessionToken(file);
    const descriptor = format === "jpg" ? buildJpgSaveDescriptor(token, quality) : buildPngSaveDescriptor(token);
    descriptor.documentID = document.id;
    const [result] = await action.batchPlay([descriptor], {});
    // Photoshop 也可能以正常完成的 Promise 返回错误描述符。
    if (!result || result._obj === "error" || result.result < 0) {
        throw Object.assign(new Error(result?.message || `Photoshop 保存失败（${result?.result ?? "无结果"}）`), {
            number: result?.result,
        });
    }
}

async function writeSlice(context, copy, folder, fileName, format, quality) {
    // 先写入同目录临时文件，保存成功后才替换目标，避免中断时留下空文件。
    const tempName = `ng-export-${Date.now()}-${Math.random().toString(36).slice(2)}.${format}`;
    const temp = await folder.createFile(tempName, { overwrite: false });
    try {
        checkCancelled(context);
        await saveSliceDocument(copy, temp, format, quality);
        checkCancelled(context);
        if (typeof folder.renameEntry === "function") {
            await folder.renameEntry(temp, fileName, { overwrite: true });
        } else {
            await temp.moveTo(folder, { newName: fileName, overwrite: true });
        }
    } catch (error) {
        try {
            await temp.delete();
        } catch (cleanupError) {
            warn(`无法清理临时文件 ${tempName}`, cleanupError);
        }
        throw error;
    }
}

export async function exportSlices(options = {}) {
    if (!app.documents || app.documents.length === 0 || !app.activeDocument) {
        throw new Error("请先打开一个 Photoshop 文档");
    }

    const mode = normalizeMode(options.mode);
    const format = normalizeFormat(options.format);
    const quality = normalizeQuality(options.quality);
    const sourceDocument = app.activeDocument;
    const sourceName = getSourceBaseName(sourceDocument);
    const slices =
        mode === "guides"
            ? buildSlices(sourceDocument, await readReferenceLines())
            : buildCustomSlices(sourceDocument, options);
    const nameContext = {
        sourceName,
        template: normalizeNameTemplate(options.exportName, sourceName),
        total: slices.length,
    };

    if (slices.length === 0) {
        throw new Error(
            mode === "guides" ? "参考线没有形成可导出的切片区域" : "自定义划分没有形成可导出的切片区域",
        );
    }

    log("choose export folder");
    const folder = await storage.localFileSystem.getFolder();
    if (!folder) {
        return { cancelled: true, count: 0, total: slices.length, format, files: [] };
    }
    log("export folder selected", { name: folder.name, nativePath: folder.nativePath });

    const files = [];
    const total = slices.length;
    let cancelled = false;
    let stage = "进入 Photoshop 导出模式";
    try {
        await enterExportModal(async context => {
            const host = context.hostControl;
            try {
                stage = "初始化导出进度";
                log(`已进入导出模式，共 ${total} 片，格式 ${format}，质量 ${quality}`);
                if (!host?.suspendHistory || !host.resumeHistory || !context.reportProgress || !sourceDocument.duplicate) {
                    throw new Error("缺少 Photoshop API v2 接口，请重新加载更新后的 manifest.json");
                }
                stage = "创建导出副本";
                context.reportProgress({ value: 0, commandName: stage });
                await withExportCopy(sourceDocument, context, async copy => {
                    const width = copy.width;
                    const height = copy.height;
                    for (const [index, slice] of slices.entries()) {
                        checkCancelled(context);
                        const fileName = formatExportName(index, format, nameContext);
                        stage = `裁切第 ${index + 1} 片（${fileName}）`;
                        log(stage);
                        context.reportProgress({
                            value: index / total,
                            commandName: `正在导出 ${index + 1}/${total} · ${fileName}`,
                        });
                        assertActiveDocument(copy);
                        const history = await host.suspendHistory({ documentID: copy.id, name: "裁切导出" });
                        checkCancelled(context);
                        const { left, top, right, bottom } = slice;
                        await copy.crop({ left, top, right, bottom });
                        checkCancelled(context);
                        stage = `保存第 ${index + 1} 片（${fileName}）`;
                        log(stage);
                        await writeSlice(context, copy, folder, fileName, format, quality);
                        files.push(fileName);

                        // 只回退副本的裁切。异常退出时宿主自动结束挂起的历史记录。
                        stage = "恢复导出副本";
                        checkCancelled(context);
                        await host.resumeHistory(history, false);
                        if (index + 1 < total && (copy.width !== width || copy.height !== height)) {
                            throw new Error("裁切未回退到原始尺寸");
                        }
                    }
                    context.reportProgress({ value: 1, commandName: `已导出 ${total}/${total}` });
                });
            } finally {
                cancelled = context.isCancelled;
            }
        });
    } catch (error) {
        if (!cancelled && error?.number !== -128 && error?.code !== -128) {
            throw new Error(`${stage}失败，已停止导出。已保留 ${files.length}/${total} 个文件。\n${error?.message || error}`);
        }
        cancelled = true;
    }

    const result = {
        count: files.length,
        total,
        cancelled,
        format,
        mode,
        quality: format === "jpg" ? quality : undefined,
        custom:
            mode === "custom"
                ? {
                      horizontalSize: options.horizontalSize,
                      horizontalUnit: normalizeDivisionUnit(options.horizontalUnit),
                      verticalSize: options.verticalSize,
                      verticalUnit: normalizeDivisionUnit(options.verticalUnit),
                  }
                : undefined,
        folderName: folder.name,
        folderPath: folder.nativePath,
        files,
    };

    log("export result", { count: files.length, total, cancelled });
    return result;
}
