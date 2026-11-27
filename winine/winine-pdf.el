;;; winine-pdf.el --- PDF.js viewer with Portal-style keyboard navigation  -*- lexical-binding: t; -*-

;;; Commentary:
;;
;; Winine counterpart of `ewv-pdf': opens local PDFs in the shared PDF.js
;; viewer (../pdf-viewer.html + ../pdfjs/) over a loopback-only HTTP server on
;; 127.0.0.1 gated by a random per-session token, so Portal-style move,
;; visual selection, and copy work identically on PDFs and web pages.

;;; Code:

(require 'cl-lib)
(require 'subr-x)
(require 'url-util)
(require 'url-parse)

(defgroup winine-pdf nil
  "PDF.js viewer for winine-browser."
  :group 'winine
  :prefix "winine-pdf-")

(defcustom winine-pdf-enable t
  "Non-nil to open local PDF files in winine's PDF.js viewer.
This enables Portal-style keyboard scrolling, visual selection, and copy."
  :type 'boolean)

(defconst winine-pdf--root-dir
  (let* ((here (file-name-directory (or load-file-name buffer-file-name)))
         (parent (file-name-directory (directory-file-name here))))
    (if (file-exists-p (expand-file-name "pdf-viewer.html" here)) here parent))
  "Directory containing pdf-viewer.html and pdfjs/.")

(defconst winine-pdf--token
  (secure-hash 'sha256 (format "wpdf-%s-%s-%s-%s" (random) (current-time) (emacs-pid) (user-uid)))
  "Per-session secret required in every loopback HTTP request path.")

(defvar winine-pdf--server nil "Loopback network process serving PDF assets and files.")
(defvar winine-pdf--port nil "TCP port bound by `winine-pdf--server'.")
(defvar winine-pdf--files (make-hash-table :test #'equal) "ID -> absolute local PDF path.")
(defvar winine-pdf--path-to-id (make-hash-table :test #'equal) "Absolute local PDF path -> ID.")
(defvar winine-pdf--next-id 0)

(defun winine-pdf--mime-type (path)
  (pcase (downcase (or (file-name-extension path) ""))
    ("html" "text/html; charset=utf-8")
    ("mjs" "text/javascript; charset=utf-8")
    ("js" "text/javascript; charset=utf-8")
    ("css" "text/css; charset=utf-8")
    ("pdf" "application/pdf")
    ("bcmap" "application/octet-stream")
    ("pfb" "application/octet-stream")
    ("ttf" "font/ttf")
    ("woff2" "font/woff2")
    ("svg" "image/svg+xml")
    ("png" "image/png")
    (_ "application/octet-stream")))

(defun winine-pdf--send-error (proc code reason)
  (when (process-live-p proc)
    (let ((body (format "%d %s\n" code reason)))
      (process-send-string
       proc
       (format "HTTP/1.1 %d %s\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s"
               code reason (string-bytes body) body))
      (delete-process proc))))

(defun winine-pdf--send-file (proc path method range-header)
  (if (not (and path (file-regular-p path) (file-readable-p path)))
      (winine-pdf--send-error proc 404 "Not Found")
    (let* ((size (file-attribute-size (file-attributes path)))
           (mime (winine-pdf--mime-type path))
           (start 0)
           (end (1- size))
           (partial nil))
      (when (and range-header
                 (string-match "\\`bytes=\\([0-9]*\\)-\\([0-9]*\\)\\'" (string-trim range-header)))
        (let ((s (match-string 1 range-header))
              (e (match-string 2 range-header)))
          (cond
           ((and (not (string-empty-p s)) (not (string-empty-p e)))
            (setq start (string-to-number s)
                  end (min (1- size) (string-to-number e))
                  partial t))
           ((not (string-empty-p s))
            (setq start (string-to-number s)
                  end (1- size)
                  partial t))
           ((not (string-empty-p e))
            (let ((suffix (string-to-number e)))
              (setq start (max 0 (- size suffix))
                    end (1- size)
                    partial t))))))
      (if (and (> size 0) (or (< start 0) (> start end) (>= start size)))
          (progn
            (process-send-string
             proc
             (format "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */%d\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                     size))
            (delete-process proc))
        (let* ((len (if (= size 0) 0 (1+ (- end start))))
               (status (if partial "206 Partial Content" "200 OK"))
               (extra (if partial
                          (format "Content-Range: bytes %d-%d/%d\r\n" start end size)
                        ""))
               (headers (format "HTTP/1.1 %s\r\nContent-Type: %s\r\nAccept-Ranges: bytes\r\n%sContent-Length: %d\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
                                status mime extra len)))
          (process-send-string proc headers)
          (when (and (not (equal method "HEAD")) (> len 0))
            (with-temp-buffer
              (set-buffer-multibyte nil)
              (let ((coding-system-for-read 'no-conversion))
                (insert-file-contents-literally path nil start (1+ end)))
              (process-send-string proc (buffer-string))))
          (delete-process proc))))))

(defun winine-pdf--resolve-asset (rel-path)
  "Resolve REL-PATH under `winine-pdf--root-dir' if it is pdf-viewer.html or under pdfjs/."
  (when (and (stringp rel-path)
             (not (string-match-p "\\(?:\\`\\|/\\)\\.\\.\\(?:/\\|\\'\\)" rel-path))
             (not (string-match-p "\\\\" rel-path))
             (or (string= rel-path "pdf-viewer.html")
                 (string-prefix-p "pdfjs/" rel-path)))
    (let* ((root (file-truename winine-pdf--root-dir))
           (full (expand-file-name rel-path root)))
      (when (and (file-exists-p full)
                 (string-prefix-p root (file-truename full)))
        full))))

(defun winine-pdf--handle-request (proc raw)
  (let* ((lines (split-string raw "\r\n"))
         (req (car lines))
         (range nil))
    (dolist (line (cdr lines))
      (when (string-match "\\`[Rr][Aa][Nn][Gg][Ee]:[ \t]*\\(.*\\)\\'" line)
        (setq range (match-string 1 line))))
    (if (not (and req (string-match "\\`\\(GET\\|HEAD\\) \\([^ ]+\\) HTTP/" req)))
        (winine-pdf--send-error proc 405 "Method Not Allowed")
      (let* ((method (match-string 1 req))
             (target (car (split-string (match-string 2 req) "\\?")))
             (prefix (concat "/" winine-pdf--token "/")))
        (if (not (string-prefix-p prefix target))
            (winine-pdf--send-error proc 403 "Forbidden")
          (let ((rest (url-unhex-string (substring target (length prefix)))))
            (cond
             ((string-prefix-p "file/" rest)
              (let* ((id (substring rest 5))
                     (path (gethash id winine-pdf--files)))
                (winine-pdf--send-file proc path method range)))
             (t
              (winine-pdf--send-file proc (winine-pdf--resolve-asset rest) method range)))))))))

(defun winine-pdf--filter (proc chunk)
  (let ((buf (concat (or (process-get proc :winine-pdf-buf) "") chunk)))
    (process-put proc :winine-pdf-buf buf)
    (when (string-match-p "\r\n\r\n" buf)
      (process-put proc :winine-pdf-buf nil)
      (condition-case nil
          (winine-pdf--handle-request proc buf)
        (error (when (process-live-p proc) (delete-process proc)))))))

(defun winine-pdf--ensure-server ()
  "Start the loopback PDF HTTP server if not already running; return its port."
  (unless (and winine-pdf--server (process-live-p winine-pdf--server))
    (setq winine-pdf--server
          (make-network-process
           :name "winine-pdf-server"
           :server t
           :host 'local
           :service t
           :family 'ipv4
           :coding 'binary
           :noquery t
           :filter #'winine-pdf--filter
           :sentinel #'ignore))
    (setq winine-pdf--port (process-contact winine-pdf--server :service)))
  winine-pdf--port)

(defun winine-pdf--stop-server ()
  (when (and winine-pdf--server (process-live-p winine-pdf--server))
    (delete-process winine-pdf--server))
  (setq winine-pdf--server nil
        winine-pdf--port nil))

(add-hook 'kill-emacs-hook #'winine-pdf--stop-server)

(defun winine-pdf--local-path (url)
  "Extract the local file path from URL if it names an existing .pdf file."
  (let* ((clean (and (stringp url) (car (split-string url "[?#]"))))
         (path
          (cond
           ((not clean) nil)
           ((string-prefix-p "file://" clean)
            (let ((raw (url-unhex-string (substring clean (length "file://")))))
              ;; Handle both file:///C:/foo.pdf and file://C:/foo.pdf.
              (if (string-match "\\`/[A-Za-z]:/" raw)
                  (substring raw 1)
                raw)))
           (t clean))))
    (when (and path
               (string-equal (downcase (or (file-name-extension path) "")) "pdf")
               (file-regular-p path))
      (expand-file-name path))))

(defun winine-pdf-viewer-url (url)
  "If `winine-pdf-enable' is non-nil and URL is a local PDF, return the viewer URL.
Returns nil when URL should be loaded directly by WebView2."
  (when (and winine-pdf-enable
             (file-exists-p (expand-file-name "pdf-viewer.html" winine-pdf--root-dir))
             (file-exists-p (expand-file-name "pdfjs/pdf.min.mjs" winine-pdf--root-dir)))
    (when-let* ((local (winine-pdf--local-path url)))
      (let* ((port (winine-pdf--ensure-server))
             (id (or (gethash local winine-pdf--path-to-id)
                     (let ((new-id (number-to-string (cl-incf winine-pdf--next-id))))
                       (puthash new-id local winine-pdf--files)
                       (puthash local new-id winine-pdf--path-to-id)
                       new-id)))
             (name (file-name-nondirectory local)))
        (format "http://127.0.0.1:%d/%s/pdf-viewer.html?file=%s&name=%s"
                port winine-pdf--token id (url-hexify-string name))))))

(provide 'winine-pdf)

;;; winine-pdf.el ends here
