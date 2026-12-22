package dev.pastracker.android.core

import java.nio.ByteBuffer

object NativeBridge {
    init {
        System.loadLibrary("pastracker_ffi")
    }

    external fun nativeInitDb(dbPath: String, seedDemo: Boolean, nowMs: Long): Boolean

    external fun nativeAppNamesDue(dbPath: String, sourceId: String, nowMs: Long): String
    external fun nativeRememberAppNames(dbPath: String, labels: String, nowMs: Long)
    external fun nativeAppIconsDue(dbPath: String, sourceId: String, nowMs: Long): String
    external fun nativeRememberAppIcon(dbPath: String, appKey: String, pngBytes: ByteArray, nowMs: Long): Boolean
    external fun nativeGetAppIconPng(dbPath: String, appKey: String): ByteArray?
    external fun nativeCanExtractMissingIcon(dbPath: String, appKey: String, nowMs: Long): Boolean
    external fun nativeRecordIconFailure(dbPath: String, appKey: String, reason: String, nowMs: Long)
    external fun nativeAppIconStatus(dbPath: String, appKey: String): String

    external fun nativeIngestUsageChunk(
        dbPath: String,
        sourceId: String,
        directBuf: ByteBuffer,
        byteLen: Int,
        untilMs: Long,
    ): Int

    external fun nativeRecordSharedUrl(
        dbPath: String,
        sourceId: String,
        rawUrl: String,
        rawTitle: String?,
        nowMs: Long,
    ): String

    external fun nativeGetActivityTimelineJson(
        dbPath: String,
        logicalDate: String?,
        dayCutoffHour: Int,
        scope: String,
        nowMs: Long,
    ): String

    external fun nativeGetTimelineDayViewJson(
        dbPath: String,
        logicalDate: String?,
        dayCutoffHour: Int,
        scope: String,
        nowMs: Long,
    ): String

    external fun nativeGetWeekTimelineViewJson(
        dbPath: String,
        anchorDate: String?,
        dayCutoffHour: Int,
        scope: String,
        nowMs: Long,
    ): String

    external fun nativeListCategoriesJson(dbPath: String): String

    external fun nativeUpsertCategoryJson(
        dbPath: String,
        id: String?,
        name: String,
        subtitle: String,
        colorHex: String,
        role: String?,
        sortOrder: Int,
        nowMs: Long,
    ): String

    external fun nativeDeleteCategoryJson(
        dbPath: String,
        categoryId: String,
        nowMs: Long,
    ): String

    external fun nativeReorderCategoriesJson(
        dbPath: String,
        orderedIdsJson: String,
        nowMs: Long,
    ): String

    external fun nativeGetAppsSitesViewJson(
        dbPath: String,
        anchorDate: String?,
        period: String,
        dayCutoffHour: Int,
        scope: String,
        nowMs: Long,
    ): String

    external fun nativeGetEntityDetailJson(
        dbPath: String,
        entityKey: String,
        anchorDate: String?,
        dayCutoffHour: Int,
        scope: String,
        nowMs: Long,
    ): String

    external fun nativeGetEntityDetailForPeriodJson(
        dbPath: String,
        entityKey: String,
        anchorDate: String?,
        period: String?,
        dayCutoffHour: Int,
        scope: String,
        nowMs: Long,
    ): String

    external fun nativeUpdateEntityMeta(
        dbPath: String,
        entityType: String,
        key: String,
        displayName: String?,
        category: Int,
        categoryId: String?,
        brandColor: String?,
        nowMs: Long,
    ): Boolean

    external fun nativeSetAppName(
        dbPath: String,
        key: String,
        name: String?,
        nowMs: Long,
    ): String

    external fun nativeHistoryBoundsMs(nowMs: Long, days: Int, dayCutoffHour: Int): LongArray?

    external fun nativeSearchUnifiedHistoryLocalV2Json(
        dbPath: String,
        query: String,
        kind: String,
        domain: String?,
        days: Int,
        originKind: Int,
        dayCutoffHour: Int,
        nowMs: Long,
    ): String

    external fun nativeBuildCloudHistorySearchUrlV2(
        dbPath: String,
        masterKey: String,
        baseUrl: String,
        fromMs: Long,
        toMs: Long,
        kind: String,
        query: String,
        domain: String?,
        originKind: Int,
        limit: Int,
    ): String

    external fun nativeSearchUnifiedHistoryLocalJson(
        dbPath: String,
        query: String,
        kind: String,
        days: Int,
        dayCutoffHour: Int,
        nowMs: Long,
    ): String

    external fun nativeBuildCloudHistorySearchUrl(
        masterKey: String,
        baseUrl: String,
        fromMs: Long,
        toMs: Long,
        kind: String,
        query: String,
        limit: Int,
    ): String

    external fun nativeMergeCloudHistorySearchJson(
        dbPath: String,
        masterKey: String,
        respJson: String,
        fromMs: Long,
        toMs: Long,
        kind: String,
        query: String,
        dayCutoffHour: Int,
        limit: Int,
    ): String

    external fun nativeSetPause(dbPath: String, nowMs: Long, durationMinutes: Int): String

    external fun nativeResume(dbPath: String, sourceId: String, nowMs: Long): String

    external fun nativeDryRunSanitizeWeb(dbPath: String, url: String, title: String?): String

    external fun nativeNormalizeCloudBaseUrl(rawUrl: String): String

    external fun nativeGenerateMasterKey(): String

    external fun nativeGetMasterKeyId(masterKey: String): String

    // For activity and metadata, null indicates failure and "" an empty queue.
    external fun nativePrepareSyncBatchJson(
        dbPath: String,
        sourceId: String,
        masterKey: String,
        nowMs: Long,
    ): String?

    external fun nativeCpuRetry(dbPath: String, batchId: String, response: String)
    external fun nativeApplySyncAck(
        dbPath: String,
        batchId: String,
        sentCount: Int,
        responseJson: String,
        nowMs: Long,
    ): Boolean

    external fun nativePrepareIconIngestBatchJson(
        dbPath: String,
        sourceId: String,
        masterKey: String,
    ): String

    external fun nativeApplyIconIngestAck(
        dbPath: String,
        batchId: String,
        syncedIconsJson: String,
        responseJson: String,
    ): Int

    external fun nativePrepareMetaPushJson(dbPath: String, masterKey: String): String?

    external fun nativeApplyMetaPushAck(
        dbPath: String,
        mutationKeysJson: String,
        responseJson: String,
    ): Boolean

    external fun nativeApplyMetaPushAckWithIcons(
        dbPath: String,
        mutationKeysJson: String,
        syncedIconsJson: String,
        responseJson: String,
    ): Int

    external fun nativeBuildPullUrl(
        dbPath: String,
        baseUrl: String,
        excludeSourceId: String?,
        replayIcons: Boolean,
        includeStorage: Boolean,
    ): String

    external fun nativeApplyPullDelta(
        dbPath: String,
        masterKey: String,
        deltaJson: String,
        nowMs: Long,
    ): Int

    external fun nativeApplyPullDeltaJson(
        dbPath: String,
        masterKey: String,
        deltaJson: String,
        nowMs: Long,
    ): String

    external fun nativeGetSyncStatusJson(dbPath: String): String

    external fun nativeHasCachedPstaBlob(
        dbPath: String,
        manifestId: String,
        sha256Hex: String,
        nowMs: Long,
    ): Boolean

    external fun nativePutCachedPstaBlob(
        dbPath: String,
        manifestId: String,
        sha256Hex: String,
        blobBytes: ByteArray,
        nowMs: Long,
    ): Boolean

    external fun nativeMergeCloudHistoryWithCachedPstaV2Json(
        dbPath: String,
        masterKey: String,
        respJson: String,
        fromMs: Long,
        toMs: Long,
        kind: String,
        query: String,
        domain: String?,
        originKind: Int,
        dayCutoffHour: Int,
        limit: Int,
        nowMs: Long,
    ): String

    external fun nativeMergeCloudHistoryWithCachedPstaJson(
        dbPath: String,
        masterKey: String,
        respJson: String,
        fromMs: Long,
        toMs: Long,
        kind: String,
        query: String,
        dayCutoffHour: Int,
        limit: Int,
        nowMs: Long,
    ): String

    external fun nativeGetCfMonitorConfigJson(dbPath: String, hasApiToken: Boolean): String

    external fun nativeSaveCfMonitorConfig(
        dbPath: String,
        accountId: String,
        d1DbId: String?,
        r2BucketName: String?,
        workerScriptName: String?,
    ): String

    external fun nativeShouldRefreshCfUsage(dbPath: String, nowMs: Long): Boolean

    external fun nativeBuildCfGraphqlRequestJson(accountId: String, nowMs: Long): String

    external fun nativeApplyCfGraphqlResponseJson(
        dbPath: String,
        respJson: String,
        hasApiToken: Boolean,
        nowMs: Long,
    ): String

    external fun nativeGetCachedCfUsageReportJson(
        dbPath: String,
        hasApiToken: Boolean,
        nowMs: Long,
    ): String

    external fun nativeParsePairingUriJson(rawUri: String): String

    external fun nativeGenerateQrMatrixJson(content: String): String

    external fun nativeComputeConfirmationCode(sessionId: String, peerPkB64: String): String

    external fun nativeBuildInviteUriJson(
        baseUrl: String,
        sessionId: String,
        claimSecret: String,
    ): String

    external fun nativeCreateInviteJoinSessionJson(sessionId: String): String

    external fun nativeCreateApprovalSessionJson(
        sourceId: String,
        os: String,
        deviceName: String,
    ): String

    external fun nativeEncryptApprovalBundleJson(
        sessionId: String,
        targetPkB64: String,
        bundleJson: String,
    ): String

    external fun nativeDecryptApprovalBundleJson(
        sessionId: String,
        ownSkB64: String,
        peerPkB64: String,
        encBundle: String,
    ): String

    external fun nativePrepareForPairedCloud(
        dbPath: String,
        newEndpoint: String,
        newKeyId: String,
        previousKeyId: String?,
    ): Boolean
}
