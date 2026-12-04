---Asynchronous batch delivery with retries. Retain the exact request body
---across retries so the API can deduplicate events.

Transport = {}
Transport.__index = Transport

local MAX_INT = 9007199254740991

-- Events handed over per tick while a restart restores the journal.
local RESTORE_SLICE = 250

-- ms between journal hand-offs; a crash loses at most this much.
local JOURNAL_INTERVAL = 500

local function nonnegativeInteger(value)
    return type(value) == 'number' and value >= 0 and value <= MAX_INT and value % 1 == 0
end

---The journal lives in server/store.js, which does all disk work off the
---server thread. Nothing here may cost more than the records it hands over.
local function journalStore()
    return exports[GetCurrentResourceName()]
end

---@return table
function Transport.new()
    math.randomseed(os.time() + GetGameTimer())
    local bootId = NewId()

    return setmetatable({
        queue = Queue.new(),
        journal = {},
        journalOpen = false,
        journalFailed = false,
        journaledDropped = 0,
        restoring = false,
        restoredItems = nil,
        restoredFlight = nil,
        eventPrefix = bootId:sub(1, 12) .. '-',
        eventSerial = 0,
        storageError = nil,
        recovered = 0,
        queuedBytes = 0,
        running = false,
        sending = false,
        inFlight = nil,
        failures = 0,
        nextAttemptAt = 0,
        attemptSerial = 0,
        activeAttempt = nil,
        bootId = bootId,
        sequence = 0,
        lastSuccessAt = nil,
        lastError = nil,
        credentialsWarned = false,
        unreportedDropped = 0,
        totals = { queued = 0, sent = 0, dropped = 0, failed = 0 },
    }, Transport)
end

local function allowedEndpoint(endpoint)
    -- Reject ambiguous URLs, embedded credentials, queries and fragments.
    if endpoint:find('[%c%s\\?#]') then return false end
    local scheme, authority = endpoint:match('^(https?)://([^/]+)')
    if not authority or authority:find('@', 1, true) then return false end
    if scheme == 'https' then return true end
    if Config.allowLocalHttp ~= true then return false end
    return authority == '127.0.0.1' or authority == '[::1]'
        or authority:match('^127%.0%.0%.1:%d+$') ~= nil
        or authority:match('^%[::1%]:%d+$') ~= nil
end

---Read credentials on each flush so convar updates apply without a restart.
---@return string|nil endpoint
---@return string|nil key
---@return string|nil signingSecret Set when the key was issued with one (protocol v2)
function Transport:Credentials()
    local endpoint = GetConvar(Config.endpointConvar, '')
    local key = GetConvar(Config.keyConvar, '')
    local signingSecret = GetConvar(Config.signingSecretConvar, '')

    endpoint = endpoint:gsub('^%s+', ''):gsub('%s+$', ''):gsub('/+$', '')
    key = key:gsub('%s+', '')
    signingSecret = signingSecret:gsub('%s+', '')

    if not allowedEndpoint(endpoint) or key == '' then
        return nil, nil, nil
    end
    return endpoint, key, signingSecret ~= '' and signingSecret or nil
end

---Encodes and queues an event. Returns false and counts a drop if encoding
---fails or the event exceeds the size limit.
---@param event table
---@return boolean queued
function Transport:Enqueue(event)
    local ok, encoded = pcall(json.encode, event)
    if not ok or type(encoded) ~= 'string' then
        self.totals.dropped += 1
        self.unreportedDropped += 1
        Debug('dropped an event that could not be encoded')
        return false
    end

    -- Player names and chat can carry broken bytes of their own, and one such
    -- event would hold up every event behind it.
    encoded = ValidText(encoded)

    if #encoded > Limits.maxEventBytes then
        self.totals.dropped += 1
        self.unreportedDropped += 1
        Warn('dropped an oversized %s.%s event (%d bytes, limit %d)',
            event.category or event.channel or '?', event.action or '?', #encoded, Limits.maxEventBytes)
        return false
    end

    self.eventSerial += 1
    local item = { id = self.eventPrefix .. self.eventSerial, json = encoded, bytes = #encoded + 1 }
    self.queue:Push(item, math.huge)
    self.queuedBytes += item.bytes
    self.totals.queued += 1
    self:Journal('E ' .. item.id .. ' ' .. encoded)
    self:TrimQueue()

    -- Flush early on a burst rather than waiting out the interval.
    if self.queue:Size() >= Config.batch.maxEvents and self:ReadyToSend() then
        self:Flush(false)
    end

    return true
end

---Drops and counts the oldest events past either queue limit.
function Transport:TrimQueue()
    local maxQueue = Config.batch.maxQueue
    local maxBytes = Config.batch.maxQueueBytes or 8388608
    local discarded
    while self.queue:Size() > 0 and (self.queue:Size() > maxQueue or self.queuedBytes > maxBytes) do
        local item = self.queue:Pop()
        self.queuedBytes = math.max(0, self.queuedBytes - item.bytes)
        self.queue.dropped += 1
        self.totals.dropped += 1
        discarded = discarded or {}
        discarded[#discarded + 1] = item.id
    end
    if discarded then self:Journal('D ' .. table.concat(discarded, ' ')) end
end

---Builds the next request body from the queue.
---@return table|nil flight
function Transport:BuildFlight()
    local budget = math.min(Config.batch.maxBodyBytes, Limits.maxBodyBytes) - 2048
    local wrapped = self.queue:PopBatch(math.min(Config.batch.maxEvents, Limits.maxBatchSize), budget)
    if #wrapped == 0 then return nil end

    local events, ids, bytes = {}, {}, 0
    for index = 1, #wrapped do
        events[index] = wrapped[index].json
        ids[index] = wrapped[index].id
        bytes += wrapped[index].bytes
    end
    self.queuedBytes = math.max(0, self.queuedBytes - bytes)

    self.sequence = math.min(self.sequence + 1, MAX_INT)

    local envelope = {
        v = SchemaVersion,
        loggerVersion = LoggerVersion,
        bootId = self.bootId,
        seq = self.sequence,
        sentAt = UtcNow(),
        droppedSinceLast = self.queue:TakeDropped() + self.unreportedDropped,
    }

    -- Events are joined as the JSON they were queued as, so a batch never
    -- encodes its events a second time.
    local ok, head = pcall(json.encode, envelope)
    if not ok or type(head) ~= 'string' or head:sub(-1) ~= '}' then
        LogError('could not encode a batch of %d events; discarding it', #events)
        self.totals.dropped += #events
        self.unreportedDropped += #events
        self:Journal('D ' .. table.concat(ids, ' '))
        return nil
    end
    local body = head:sub(1, -2) .. ',"events":[' .. table.concat(events, ',') .. ']}'

    self.unreportedDropped = 0
    self:Journal('B ' .. table.concat(ids, ',') .. ' ' .. body)
    return { body = body, count = #events, ids = ids }
end

---Signs the timestamp, nonce and body digest for replay protection.
---With a signing secret (v2) the request is always signed and names the key by
---its prefix; without one (v1) it is signed with the bearer key's secret.
---@param key string
---@param signingSecret string|nil
---@param body string
---@return table
local function signatureHeaders(key, signingSecret, body)
    if signingSecret then
        return exports[GetCurrentResourceName()]:SignLogBatchV2(key, signingSecret, body)
    end
    if not Config.signRequests then return {} end
    return exports[GetCurrentResourceName()]:SignLogBatch(key, body)
end

---Exponential backoff with jitter to spread retries across servers.
---@param status number|string
function Transport:ScheduleRetry(status)
    self.failures += 1
    local exponent = math.min(self.failures - 1, 20)
    local delay = math.min(Config.retry.maxDelay, Config.retry.baseDelay * (2 ^ exponent))

    -- An authentication failure will not fix itself by retrying sooner.
    if status == 401 or status == 403 then delay = Config.retry.maxDelay end

    local jitter = math.random(0, math.max(1, math.floor(delay * 0.25)))
    self.nextAttemptAt = GetGameTimer() + delay + jitter
    self.lastError = ('HTTP %s'):format(status)
    self.totals.failed += 1

    -- Limit warning output to the first failure and maximum-backoff attempts.
    if self.failures == 1 then
        if status == 401 or status == 403 then
            local _, _, signingSecret = self:Credentials()
            Warn('ingest rejected the credentials (HTTP %s); check %s', status,
                signingSecret and (Config.keyConvar .. ' and ' .. Config.signingSecretConvar) or Config.keyConvar)
        else
            Warn('ingest returned %s; retrying with backoff', status)
        end
    elseif self.failures % 10 == 0 then
        Warn('ingest still failing after %d attempts (last: %s); %d events queued',
            self.failures, tostring(status), self.queue:Size())
    end
end

---@param flight table
---@param attemptId number
---@param status any
---@param responseBody any
function Transport:HandleResponse(flight, attemptId, status, responseBody)
    if self.inFlight ~= flight or self.activeAttempt ~= attemptId then return end

    self.sending = false
    self.activeAttempt = nil
    status = tonumber(status) or 0

    if status == 202 or status == 200 then
        -- Retry unless the receipt accounts for the entire batch.
        local valid, receipt = pcall(json.decode, responseBody or '')
        if not valid or type(receipt) ~= 'table' or not nonnegativeInteger(receipt.accepted)
            or not nonnegativeInteger(receipt.duplicates) or not nonnegativeInteger(receipt.rejected)
            or receipt.accepted + receipt.duplicates + receipt.rejected ~= flight.count then
            self:ScheduleRetry('invalid_receipt')
            return
        end
        self.totals.dropped += receipt.rejected
        self.unreportedDropped += receipt.rejected
        self.inFlight = nil
        self.failures = 0
        self.nextAttemptAt = 0
        self.lastError = nil
        self.lastSuccessAt = UtcNow()
        self.totals.sent += receipt.accepted + receipt.duplicates
        self:Journal('D ' .. table.concat(flight.ids, ' '))

        Debug('sent %d events (accepted %d, duplicates %d, rejected %d)',
            flight.count, receipt.accepted, receipt.duplicates, receipt.rejected)
        return
    end

    -- Discard permanent 4xx failures so they do not block the queue.
    -- Authentication and rate-limit failures remain retryable.
    if status == 400 or status == 413 or status == 415 or status == 422 then
        self.inFlight = nil
        self.totals.dropped += flight.count
        self.unreportedDropped += flight.count
        self.lastError = ('HTTP %s rejected the batch'):format(status)
        self:Journal('D ' .. table.concat(flight.ids, ' '))
        LogError('ingest rejected a batch with HTTP %s; %d events discarded. Response: %s',
            status, flight.count, tostring(responseBody):sub(1, 300))
        return
    end

    self:ScheduleRetry(status)
end

---@param endpoint string
---@param key string
---@param signingSecret string|nil
function Transport:Send(endpoint, key, signingSecret)
    local flight = self.inFlight
    if not flight or self.sending then return end

    self.attemptSerial += 1
    local attemptId = self.attemptSerial
    self.activeAttempt = attemptId
    self.sending = true

    local headers = {
        ['Content-Type'] = 'application/json',
        ['User-Agent'] = ('vanish_logger/%s'):format(LoggerVersion),
    }
    -- v2 never sends the bearer key; the API refuses a request carrying both.
    if not signingSecret then headers['Authorization'] = 'Bearer ' .. key end
    local signed, signature = pcall(signatureHeaders, key, signingSecret, flight.body)
    if not signed then
        self.sending = false
        self.activeAttempt = nil
        self:ScheduleRetry('signing_unavailable')
        return
    end
    for name, value in pairs(signature) do
        headers[name] = value
    end

    local ok, err = pcall(PerformHttpRequest, endpoint .. '/ingest/v1/events', function(status, body)
        self:HandleResponse(flight, attemptId, status, body)
    end, 'POST', flight.body, headers, { followLocation = false })

    if not ok then
        self.sending = false
        self.activeAttempt = nil
        Debug('PerformHttpRequest raised: %s', tostring(err))
        self:ScheduleRetry(0)
        return
    end

    -- Time out stalled requests whose callback never fires.
    SetTimeout(Config.retry.httpTimeout, function()
        if self.inFlight ~= flight or self.activeAttempt ~= attemptId then return end
        self.sending = false
        self.activeAttempt = nil
        self:ScheduleRetry('timeout')
    end)
end

---Whether a request could be sent right now.
---@return boolean
function Transport:ReadyToSend()
    return not self.sending and not self.restoring and self.nextAttemptAt <= GetGameTimer()
end

---Sends the next batch if one is due.
---@param force? boolean Ignore backoff, used on shutdown
function Transport:Flush(force)
    -- Restored events go out first, so sending waits for the restore.
    if self.sending or self.restoring then return end
    if not force and self.nextAttemptAt > GetGameTimer() then return end

    local endpoint, key, signingSecret = self:Credentials()
    if not endpoint or not key then
        if not self.credentialsWarned then
            Warn('missing credentials or refused endpoint. Use HTTPS and set "%s" and "%s" in server.cfg. Events remain queued.',
                Config.endpointConvar, Config.keyConvar)
            self.credentialsWarned = true
        end
        return
    end
    self.credentialsWarned = false

    if not self.inFlight then self.inFlight = self:BuildFlight() end
    if self.inFlight then self:Send(endpoint, key, signingSecret) end
end

function Transport:Start()
    if self.running then return end
    self.running = true
    self:OpenJournal()

    CreateThread(function()
        while self.restoring and self.running do
            Wait(self:RestoreStep() == 'loading' and 50 or 0)
        end
    end)

    CreateThread(function()
        while self.running do
            Wait(JOURNAL_INTERVAL)
            self:WriteJournal()
        end
    end)

    CreateThread(function()
        while self.running do
            Wait(Config.batch.flushInterval)
            self:Flush(false)
        end
    end)
end

---Attempt a final flush and save what is still pending. onResourceStop does
---not guarantee that an asynchronous request will complete.
function Transport:Stop()
    if not self.running then return end
    self.running = false
    self:Flush(true)
    self:CloseJournal()
end

---@return table
function Transport:Status()
    local endpoint, key, signingSecret = self:Credentials()
    return {
        configured = endpoint ~= nil and key ~= nil,
        endpoint = endpoint or GetConvar(Config.endpointConvar, ''),
        protocol = signingSecret and 'v2' or 'v1',
        running = self.running,
        queued = self.queue:Size(),
        queuedBytes = self.queuedBytes,
        inFlight = self.inFlight and self.inFlight.count or 0,
        failures = self.failures,
        lastSuccessAt = self.lastSuccessAt,
        lastError = self.lastError,
        loggerVersion = LoggerVersion,
        schemaVersion = SchemaVersion,
        bootId = self.bootId,
        totals = self.totals,
        storageError = self:StorageError(),
        recovered = self.recovered,
    }
end

---Records a journal line. They reach store.js in one hand-off per interval.
---@param record string
function Transport:Journal(record)
    if Config.persistence == false or self.journalFailed then return end
    self.journal[#self.journal + 1] = record
end

---@param reason any
function Transport:JournalFailed(reason)
    self.journalFailed = true
    self.journalOpen = false
    self.journal = {}
    self.storageError = 'Pending-log journal unavailable; events are kept in memory only'
    Warn('%s (%s)', self.storageError, tostring(reason))
end

---@return string|nil
function Transport:TakeJournal()
    local dropped = self.unreportedDropped + self.queue.dropped
    if dropped ~= self.journaledDropped then
        self.journaledDropped = dropped
        self.journal[#self.journal + 1] = 'U ' .. dropped
    end
    if #self.journal == 0 then return nil end
    local chunk = table.concat(self.journal, '\n')
    self.journal = {}
    return chunk
end

---Hands the records since the last call to store.js, which writes them in
---the background.
function Transport:WriteJournal()
    if not self.journalOpen then return end
    local chunk = self:TakeJournal()
    if not chunk then return end
    local ok, err = pcall(function() return journalStore():AppendJournal(chunk) end)
    if not ok then self:JournalFailed(err) end
end

function Transport:CloseJournal()
    if not self.journalOpen then return end
    local chunk = self:TakeJournal()
    self.journalOpen = false
    local ok, result = pcall(function() return journalStore():CloseJournal(chunk) end)
    if not ok or (type(result) == 'table' and result.error) then
        Warn('pending logs could not be saved at shutdown: %s', tostring(ok and result.error or result))
    end
end

---@return string|nil
function Transport:StorageError()
    if self.storageError or not self.journalOpen then return self.storageError end
    local ok, status = pcall(function() return journalStore():JournalStatus() end)
    if ok and type(status) == 'table' and type(status.error) == 'string' then return status.error end
    return nil
end

---Starts reading the journal in the background. Events queued meanwhile are
---journaled as usual and sent after the restored ones.
function Transport:OpenJournal()
    if Config.persistence == false or self.journalFailed then return end
    local ok, err = pcall(function() return journalStore():OpenJournal() end)
    if not ok then
        self:JournalFailed(err)
        return
    end
    self.journalOpen = true
    self.restoring = true
    self.restoredItems = {}
end

---Takes one bounded slice of the restored events.
---@return string state loading, more or done
function Transport:RestoreStep()
    if not self.restoring then return 'done' end
    local ok, reply = pcall(function() return journalStore():TakeRestoredLogs(RESTORE_SLICE) end)
    if not ok or type(reply) ~= 'table' then
        self:JournalFailed(ok and 'no reply' or reply)
        self:FinishRestore()
        return 'done'
    end
    if reply.state == 'loading' then return 'loading' end

    if type(reply.flight) == 'table' then self.restoredFlight = reply.flight end
    if nonnegativeInteger(reply.dropped) then
        self.unreportedDropped += reply.dropped
    end
    if nonnegativeInteger(reply.skipped) and reply.skipped > 0 then
        Warn('skipped %d damaged pending-log records', reply.skipped)
    end
    if type(reply.notice) == 'string' then Warn('%s', reply.notice) end

    local items = self.restoredItems
    for _, entry in ipairs(reply.events or {}) do
        local id, encoded = entry[1], entry[2]
        if type(id) == 'string' and type(encoded) == 'string' then
            items[#items + 1] = { id = id, json = encoded, bytes = #encoded + 1 }
        end
    end

    if reply.done then
        self:FinishRestore()
        return 'done'
    end
    return 'more'
end

---Puts restored events ahead of the ones queued since the start.
function Transport:FinishRestore()
    local restored = self.restoredItems or {}
    local flight = self.restoredFlight
    self.restoredItems = nil
    self.restoredFlight = nil

    local current = self.queue
    self.queue = Queue.new()
    self.queue.dropped = current.dropped
    self.queuedBytes = 0
    for _, item in ipairs(restored) do
        self.queue:Push(item, math.huge)
        self.queuedBytes += item.bytes
    end
    while current:Size() > 0 do
        local item = current:Pop()
        self.queue:Push(item, math.huge)
        self.queuedBytes += item.bytes
    end

    if flight and type(flight.body) == 'string' and type(flight.ids) == 'table' and #flight.ids > 0 then
        self.inFlight = { body = flight.body, count = #flight.ids, ids = flight.ids }
    end
    self.recovered = #restored + (self.inFlight and self.inFlight.count or 0)
    self:TrimQueue()
    self.restoring = false
end
