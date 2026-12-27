/*
  Run manually in the existing Fuelark database after backup / staging verification.
  Creates ONLY new alert history and delivery tables. Existing procedure code unchanged.
  Existing AssignedDeviceToUser alert flags and LastChecked columns must already exist.
*/
SET XACT_ABORT ON;
GO
IF COL_LENGTH('dbo.AssignedDeviceToUser','BatteryDisconnect') IS NULL
OR COL_LENGTH('dbo.AssignedDeviceToUser','NetworkIssue') IS NULL
OR COL_LENGTH('dbo.AssignedDeviceToUser','SensorDisconnect') IS NULL
OR COL_LENGTH('dbo.AssignedDeviceToUser','LastCheckedBatteryDisconnect') IS NULL
OR COL_LENGTH('dbo.AssignedDeviceToUser','LastCheckedNetworkIssue') IS NULL
OR COL_LENGTH('dbo.AssignedDeviceToUser','LastCheckedSensorDisconnect') IS NULL
    THROW 50001, 'Required AssignedDeviceToUser alert columns are missing.', 1;
GO
BEGIN TRANSACTION;
IF OBJECT_ID('dbo.DeviceAlertEventHistory', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.DeviceAlertEventHistory (
        EventId bigint IDENTITY(1,1) NOT NULL CONSTRAINT PK_DeviceAlertEventHistory PRIMARY KEY,
        UserId int NOT NULL,
        DeviceInfoId int NOT NULL,
        AlertType varchar(24) NOT NULL
            CONSTRAINT CK_DeviceAlertEventHistory_Type CHECK (AlertType IN ('BatteryDisconnect','NetworkIssue','SensorDisconnect')),
        OpenedUtc datetime2(0) NOT NULL CONSTRAINT DF_DeviceAlertEventHistory_Opened DEFAULT SYSUTCDATETIME(),
        ObservedPacketUtc datetime2(0) NULL,
        ObservedReceiveUtc datetime2(0) NULL,
        ObservedVoltage decimal(18,4) NULL,
        ObservedFuelEdc decimal(18,4) NULL,
        SentUtc datetime2(0) NULL,
        ResolvedUtc datetime2(0) NULL,
        ResolutionReason varchar(50) NULL
    );
    CREATE UNIQUE INDEX UX_DeviceAlertEventHistory_Active
        ON dbo.DeviceAlertEventHistory(UserId,DeviceInfoId) WHERE ResolvedUtc IS NULL;
    CREATE INDEX IX_DeviceAlertEventHistory_Device
        ON dbo.DeviceAlertEventHistory(DeviceInfoId,AlertType,ResolvedUtc) INCLUDE (UserId,SentUtc);
END;

IF OBJECT_ID('dbo.DeviceAlertDeliveryHistory', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.DeviceAlertDeliveryHistory (
        DeliveryId bigint IDENTITY(1,1) NOT NULL CONSTRAINT PK_DeviceAlertDeliveryHistory PRIMARY KEY,
        EventId bigint NOT NULL CONSTRAINT FK_DeviceAlertDeliveryHistory_Event
            REFERENCES dbo.DeviceAlertEventHistory(EventId),
        Recipient nvarchar(254) NOT NULL,
        DeliveryStatus varchar(12) NOT NULL CONSTRAINT DF_DeviceAlertDeliveryHistory_Status DEFAULT 'Pending'
            CONSTRAINT CK_DeviceAlertDeliveryHistory_Status CHECK (DeliveryStatus IN ('Pending','Sending','Sent','Uncertain','Cancelled')),
        Attempts int NOT NULL CONSTRAINT DF_DeviceAlertDeliveryHistory_Attempts DEFAULT 0,
        CreatedUtc datetime2(0) NOT NULL CONSTRAINT DF_DeviceAlertDeliveryHistory_Created DEFAULT SYSUTCDATETIME(),
        AttemptedUtc datetime2(0) NULL,
        SentUtc datetime2(0) NULL,
        LastError nvarchar(300) NULL,
        CONSTRAINT UQ_DeviceAlertDeliveryHistory_Event_Recipient UNIQUE (EventId,Recipient)
    );
    CREATE INDEX IX_DeviceAlertDeliveryHistory_Status ON dbo.DeviceAlertDeliveryHistory(DeliveryStatus,EventId);
END;
COMMIT TRANSACTION;
GO
