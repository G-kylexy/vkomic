import { NativeModules, NativeEventEmitter, Platform } from 'react-native';

const { NativeDownloadModule } = NativeModules;

interface DownloadProgressEvent {
    id: string;
    receivedBytes: number;
    totalBytes: number;
    progress: number;
    speed: number;
    path?: string;
}

interface DownloadCompleteEvent {
    id: string;
    receivedBytes: number;
    totalBytes: number;
    progress: number;
    path?: string;
}

interface DownloadErrorEvent {
    id: string;
    error: string;
}

type ProgressCallback = (event: DownloadProgressEvent) => void;
type CompleteCallback = (event: DownloadCompleteEvent) => void;
type ErrorCallback = (event: DownloadErrorEvent) => void;

class NativeDownloadService {
    private emitter: NativeEventEmitter | null = null;
    private progressListeners = new Map<string, ProgressCallback>();
    private completeListeners = new Map<string, CompleteCallback>();
    private errorListeners = new Map<string, ErrorCallback>();
    private subscriptions: { remove: () => void }[] = [];

    constructor() {
        if (Platform.OS === 'android' && NativeDownloadModule) {
            this.emitter = new NativeEventEmitter(NativeDownloadModule);
            this.setupListeners();
        }
    }

    private setupListeners() {
        if (!this.emitter) return;

        // Progress events
        const progressSub = this.emitter.addListener('NativeDownloadProgress', (event: DownloadProgressEvent) => {
            const callback = this.progressListeners.get(event.id);
            if (callback) {
                callback(event);
            }
        });
        this.subscriptions.push(progressSub);

        // Complete events
        const completeSub = this.emitter.addListener('NativeDownloadComplete', (event: DownloadCompleteEvent) => {
            const callback = this.completeListeners.get(event.id);
            if (callback) {
                callback(event);
            }
            // Cleanup listeners
            this.progressListeners.delete(event.id);
            this.completeListeners.delete(event.id);
            this.errorListeners.delete(event.id);
        });
        this.subscriptions.push(completeSub);

        // Error events
        const errorSub = this.emitter.addListener('NativeDownloadError', (event: DownloadErrorEvent) => {
            const callback = this.errorListeners.get(event.id);
            if (callback) {
                callback(event);
            }
            // Cleanup listeners
            this.progressListeners.delete(event.id);
            this.completeListeners.delete(event.id);
            this.errorListeners.delete(event.id);
        });
        this.subscriptions.push(errorSub);
    }

    /**
     * Démarre un téléchargement avec support de reprise automatique
     */
    async startDownload(
        id: string,
        url: string,
        filePath: string,
        callbacks: {
            onProgress?: ProgressCallback;
            onComplete?: CompleteCallback;
            onError?: ErrorCallback;
        }
    ): Promise<boolean> {
        if (Platform.OS !== 'android' || !NativeDownloadModule) {
            console.warn('NativeDownload: Module not available');
            return false;
        }

        // Register callbacks
        if (callbacks.onProgress) {
            this.progressListeners.set(id, callbacks.onProgress);
        }
        if (callbacks.onComplete) {
            this.completeListeners.set(id, callbacks.onComplete);
        }
        if (callbacks.onError) {
            this.errorListeners.set(id, callbacks.onError);
        }

        try {
            return await NativeDownloadModule.startDownload(id, url, filePath);
        } catch (e) {
            console.error('NativeDownload: startDownload error', e);
            // Cleanup on error
            this.progressListeners.delete(id);
            this.completeListeners.delete(id);
            this.errorListeners.delete(id);
            throw e;
        }
    }

    /**
     * Démarre un téléchargement directement vers un dossier SAF (Android)
     */
    async startDownloadToSaf(
        id: string,
        url: string,
        safFolderUri: string,
        fileName: string,
        mimeType: string,
        callbacks: {
            onProgress?: ProgressCallback;
            onComplete?: CompleteCallback;
            onError?: ErrorCallback;
        },
        existingUri?: string
    ): Promise<boolean> {
        if (Platform.OS !== 'android' || !NativeDownloadModule || !NativeDownloadModule.startDownloadToSaf) {
            console.warn('NativeDownload: startDownloadToSaf not available');
            return false;
        }

        // Register callbacks
        if (callbacks.onProgress) {
            this.progressListeners.set(id, callbacks.onProgress);
        }
        if (callbacks.onComplete) {
            this.completeListeners.set(id, callbacks.onComplete);
        }
        if (callbacks.onError) {
            this.errorListeners.set(id, callbacks.onError);
        }

        try {
            if (existingUri) {
                console.log(`[NativeDownload] Resuming SAF download with existing URI: ${existingUri}`);
            }
            return await NativeDownloadModule.startDownloadToSaf(id, url, safFolderUri, fileName, mimeType, existingUri || null);
        } catch (e) {
            console.error('NativeDownload: startDownloadToSaf error', e);
            this.progressListeners.delete(id);
            this.completeListeners.delete(id);
            this.errorListeners.delete(id);
            throw e;
        }
    }


    /**
     * Met en pause un téléchargement (le fichier partiel est conservé)
     */
    async pauseDownload(id: string): Promise<boolean> {
        if (Platform.OS !== 'android' || !NativeDownloadModule) {
            return false;
        }

        // Remove callbacks
        this.progressListeners.delete(id);
        this.completeListeners.delete(id);
        this.errorListeners.delete(id);

        try {
            return await NativeDownloadModule.pauseDownload(id);
        } catch (e) {
            console.error('NativeDownload: pauseDownload error', e);
            return false;
        }
    }

    /**
     * Annule un téléchargement
     * @param deleteFile Si true, supprime le fichier partiel
     * @param partialUri Fichier SAF d'un téléchargement en pause (plus de tâche native)
     */
    async cancelDownload(id: string, deleteFile: boolean = true, partialUri?: string): Promise<boolean> {
        if (Platform.OS !== 'android' || !NativeDownloadModule) {
            return false;
        }

        // Remove callbacks
        this.progressListeners.delete(id);
        this.completeListeners.delete(id);
        this.errorListeners.delete(id);

        try {
            return await NativeDownloadModule.cancelDownload(id, deleteFile, partialUri ?? null);
        } catch (e) {
            console.error('NativeDownload: cancelDownload error', e);
            return false;
        }
    }

    /**
     * Vérifie si un fichier partiel existe et retourne sa taille
     */
    async getPartialFileSize(filePath: string): Promise<number> {
        if (Platform.OS !== 'android' || !NativeDownloadModule) {
            return 0;
        }

        try {
            return await NativeDownloadModule.getPartialFileSize(filePath);
        } catch (e) {
            return 0;
        }
    }

    /**
     * Vérifie si un téléchargement est actif
     */
    async isDownloading(id: string): Promise<boolean> {
        if (Platform.OS !== 'android' || !NativeDownloadModule) {
            return false;
        }

        try {
            return await NativeDownloadModule.isDownloading(id);
        } catch (e) {
            return false;
        }
    }

    /**
     * Disponibilité du module
     */
    isAvailable(): boolean {
        return Platform.OS === 'android' && !!NativeDownloadModule;
    }

    /**
     * Finalise le téléchargement (copie rapide vers SAF)
     */
    async finalizeDownload(tempPath: string, folderUri: String, fileName: string, mimeType: string): Promise<string | null> {
        if (!this.isAvailable() || !NativeDownloadModule.finalizeDownload) {
            throw new Error("Native optimization not available");
        }
        return await NativeDownloadModule.finalizeDownload(tempPath, folderUri, fileName, mimeType);
    }

    /**
     * Retourne l'URI du sous-dossier `name` dans un dossier SAF, en le créant si besoin.
     */
    async ensureSafSubfolder(folderUri: string, name: string): Promise<string> {
        if (!this.isAvailable() || !NativeDownloadModule.ensureSafSubfolder) {
            throw new Error("Native SAF folders not available");
        }
        return await NativeDownloadModule.ensureSafSubfolder(folderUri, name);
    }

    /**
     * Jaquette d'un dossier de BD (page 1 du premier tome), en cache : URI file:// ou null.
     */
    async getFolderCover(folderUri: string, width: number): Promise<string | null> {
        if (!this.isAvailable() || !NativeDownloadModule.getFolderCover) return null;
        try {
            return await NativeDownloadModule.getFolderCover(folderUri, Math.round(width));
        } catch {
            return null;
        }
    }

    /**
     * Couverture d'un album (PDF, CBZ ou CBR) : sa page 1, en cache. URI file:// ou null.
     */
    async getFileCover(fileUri: string, name: string, size: number, modified: number, width: number): Promise<string | null> {
        if (!this.isAvailable() || !NativeDownloadModule.getFileCover) return null;
        try {
            return await NativeDownloadModule.getFileCover(fileUri, name, size, modified, Math.round(width));
        } catch {
            return null;
        }
    }

    /**
     * Liste rapide d'un dossier SAF avec métadonnées
     */
    async listSafDirectory(folderUri: string): Promise<Array<{
        uri: string;
        name: string;
        size: number;
        lastModified: number;
        isDirectory: boolean;
    }>> {
        if (!this.isAvailable() || !NativeDownloadModule.listSafDirectory) {
            return [];
        }
        try {
            return await NativeDownloadModule.listSafDirectory(folderUri);
        } catch (e) {
            console.error("listSafDirectory error", e);
            return [];
        }
    }

    /** Tous les fichiers d'un dossier SAF, sous-dossiers compris, en un seul appel natif. */
    async listSafTree(folderUri: string): Promise<Array<{ path: string; name: string }> | null> {
        if (!this.isAvailable() || !NativeDownloadModule.listSafTree) return null;
        return NativeDownloadModule.listSafTree(folderUri);
    }

    /**
     * Cleanup all subscriptions
     */
    destroy() {
        this.subscriptions.forEach(sub => sub.remove());
        this.subscriptions = [];
        this.progressListeners.clear();
        this.completeListeners.clear();
        this.errorListeners.clear();
    }
}

// Singleton instance
export const nativeDownload = new NativeDownloadService();

// Helper function to format bytes
export const formatBytes = (bytes: number, decimals = 2): string => {
    if (!bytes || bytes <= 0) return '0 B';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
};
